"""Pre sign-up trigger: demo environment, so auto-confirm users (no email/verification)
and reject sign-ups that do not request a valid role."""
import json

VALID_ROLES = {"developer", "compliance-admin"}


def handler(event, _context):
    role = event["request"].get("userAttributes", {}).get("custom:role")
    if role not in VALID_ROLES:
        raise Exception("Please choose a role: developer or compliance-admin")
    event["response"]["autoConfirmUser"] = True
    print(json.dumps({"level": "AUDIT", "msg": "signup", "username": event.get("userName"), "role": role}))
    return event
