# A simulated AWS for scripts/aws/drill.sh: moto (https://docs.getmoto.org), plus the few things
# our Terraform uses that moto lacks. Nothing here ever talks to real AWS.
import json
import sys
import uuid

from moto.awslambda.models import LambdaFunction
from moto.logs.responses import LogsResponse
from moto.s3.models import FakeBucket, FakeDeleteMarker

# Saved Logs Insights queries: not in moto.
queries = {}


def put_query_definition(self):
    q = json.loads(self.body)
    i = q.get("queryDefinitionId") or str(uuid.uuid4())
    queries[i] = {**q, "queryDefinitionId": i}
    return json.dumps({"queryDefinitionId": i})


def describe_query_definitions(self):
    prefix = json.loads(self.body).get("queryDefinitionNamePrefix", "")
    return json.dumps({"queryDefinitions": [q for q in queries.values() if q["name"].startswith(prefix)]})


def delete_query_definition(self):
    return json.dumps({"success": queries.pop(json.loads(self.body)["queryDefinitionId"], None) is not None})


LogsResponse.put_query_definition = put_query_definition
LogsResponse.describe_query_definitions = describe_query_definitions
LogsResponse.delete_query_definition = delete_query_definition

# The Lambda Web Adapter layer lives in another AWS account, which moto can't look up.
LambdaFunction._get_layers_data = lambda self, arns: [{"Arn": a, "CodeSize": 1} for a in arns]
# moto can't empty a versioned bucket that has delete markers.
FakeDeleteMarker.dispose = lambda self, *a, **k: None
# The state bucket refuses plain HTTP, which is all this local server speaks.
FakeBucket.get_permission = lambda self, *a, **k: __import__("moto.iam.access_control", fromlist=["x"]).PermissionResult.NEUTRAL

from moto.server import main  # noqa: E402

main(["-H", "127.0.0.1", "-p", sys.argv[1]])
