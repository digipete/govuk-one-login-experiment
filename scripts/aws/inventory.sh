#!/usr/bin/env bash
# List everything in AWS that belongs to this project (tag Project=govuk-ol, plus IAM roles,
# which the tagging API does not cover). After a full teardown this should print nothing
# under either heading. Note: the tagging API can show deleted resources for a few minutes.
source "$(dirname "$0")/common.sh"
echo "Resources tagged Project=$PROJECT in $AWS_REGION:"
aws resourcegroupstaggingapi get-resources --tag-filters "Key=Project,Values=$PROJECT" \
  --query 'ResourceTagMappingList[].[ResourceARN, Tags[?Key==`Environment`]|[0].Value || `bootstrap`]' --output text | sort | sed 's/^/  /'
echo "IAM roles named $PROJECT-*:"
aws iam list-roles --query "Roles[?starts_with(RoleName, '$PROJECT-')].RoleName" --output text | tr '\t' '\n' | sed '/^$/d; s/^/  /'
