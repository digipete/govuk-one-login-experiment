// Small key-value store with TTLs, used for sessions, user records, handoff codes
// and logout return URLs.
//   - TABLE_NAME set   -> DynamoDB (one table, partition key "pk", TTL attribute "expiresAt")
//   - TABLE_NAME unset -> in-memory Map (local development only)
// Lambda runs many copies of the app, so anything kept between requests MUST go here.
import session from "express-session";

const now = () => Math.floor(Date.now() / 1000);
const expired = (item) => item?.expiresAt && item.expiresAt <= now();

function memoryKv() {
  const m = new Map();
  const read = (key) => {
    const item = m.get(key);
    if (!item || expired(item)) return undefined;
    return JSON.parse(item.data);
  };
  return {
    kind: "memory",
    async get(key) {
      return read(key);
    },
    async put(key, value, ttlSeconds) {
      m.set(key, { data: JSON.stringify(value), expiresAt: ttlSeconds ? now() + ttlSeconds : undefined });
    },
    async putIfAbsent(key, value) {
      const existing = read(key);
      if (existing !== undefined) return existing;
      await this.put(key, value);
      return value;
    },
    async take(key) {
      const value = read(key);
      m.delete(key);
      return value;
    },
    async del(key) {
      m.delete(key);
    },
    // Read-modify-write. Single process, so no other writer can interleave.
    async update(key, mutate) {
      const next = mutate(read(key));
      await this.put(key, next);
      return next;
    },
  };
}

async function dynamoKv(tableName) {
  const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } = await import("@aws-sdk/lib-dynamodb");
  const raw = async (key) =>
    (await doc.send(new GetCommand({ TableName: tableName, Key: { pk: key }, ConsistentRead: true }))).Item;
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {})
  );
  // DynamoDB TTL deletes lazily (can take hours), so we also check expiry on read.
  const decode = (item) => (!item || expired(item) ? undefined : JSON.parse(item.data));
  const item = (key, value, ttlSeconds) => ({
    pk: key,
    data: JSON.stringify(value),
    ...(ttlSeconds ? { expiresAt: now() + ttlSeconds } : {}),
  });
  return {
    kind: "dynamodb",
    async get(key) {
      const out = await doc.send(new GetCommand({ TableName: tableName, Key: { pk: key }, ConsistentRead: true }));
      return decode(out.Item);
    },
    async put(key, value, ttlSeconds) {
      await doc.send(new PutCommand({ TableName: tableName, Item: item(key, value, ttlSeconds) }));
    },
    async putIfAbsent(key, value) {
      try {
        await doc.send(
          new PutCommand({
            TableName: tableName,
            Item: item(key, value),
            ConditionExpression: "attribute_not_exists(pk)",
          })
        );
        return value;
      } catch (err) {
        if (err.name !== "ConditionalCheckFailedException") throw err;
        return this.get(key);
      }
    },
    // Atomic read-and-delete: a value can be taken exactly once (single-use codes).
    async take(key) {
      const out = await doc.send(
        new DeleteCommand({ TableName: tableName, Key: { pk: key }, ReturnValues: "ALL_OLD" })
      );
      return decode(out.Attributes);
    },
    async del(key) {
      await doc.send(new DeleteCommand({ TableName: tableName, Key: { pk: key } }));
    },
    // Read-modify-write with optimistic locking ("ver"), so two people updating the same
    // record at once (e.g. two parties on one application) cannot overwrite each other.
    async update(key, mutate) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = await raw(key);
        const ver = current?.ver ?? 0;
        const next = mutate(decode(current));
        try {
          await doc.send(
            new PutCommand({
              TableName: tableName,
              Item: { ...item(key, next), ver: ver + 1 },
              ConditionExpression: current ? "ver = :v OR attribute_not_exists(ver)" : "attribute_not_exists(pk)",
              ...(current ? { ExpressionAttributeValues: { ":v": ver } } : {}),
            })
          );
          return next;
        } catch (err) {
          if (err.name !== "ConditionalCheckFailedException") throw err;
        }
      }
      throw new Error(`Too many concurrent updates to ${key}`);
    },
  };
}

export const kv = process.env.TABLE_NAME ? await dynamoKv(process.env.TABLE_NAME) : memoryKv();

export class KvSessionStore extends session.Store {
  constructor(store, defaultTtlSeconds = 3600) {
    super();
    this.store = store;
    this.defaultTtl = defaultTtlSeconds;
  }
  ttl(sess) {
    const ms = sess?.cookie?.maxAge;
    return ms ? Math.ceil(ms / 1000) : this.defaultTtl;
  }
  get(sid, cb) {
    this.store.get(`sess#${sid}`).then((v) => cb(null, v ?? null), cb);
  }
  set(sid, sess, cb = () => {}) {
    this.store.put(`sess#${sid}`, sess, this.ttl(sess)).then(() => cb(), cb);
  }
  touch(sid, sess, cb = () => {}) {
    this.set(sid, sess, cb);
  }
  destroy(sid, cb = () => {}) {
    this.store.del(`sess#${sid}`).then(() => cb(), cb);
  }
}
