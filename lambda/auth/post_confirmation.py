"""Post confirmation trigger: place the new user in the Cognito group matching the role
chosen at sign-up. Group membership (not the editable attribute) is what the API authorizes on."""
import json
import os

import boto3

cognito = boto3.client("cognito-idp")
VALID_ROLES = {"developer", "compliance-admin"}


def handler(event, _context):
    if event.get("triggerSource") != "PostConfirmation_ConfirmSignUp":
        return event
    role = event["request"]["userAttributes"].get("custom:role")
    if role in VALID_ROLES:
        cognito.admin_add_user_to_group(UserPoolId=event["userPoolId"], Username=event["userName"], GroupName=role)
    print(json.dumps({"level": "AUDIT", "msg": "role-assigned", "username": event["userName"], "role": role}))
    return event
