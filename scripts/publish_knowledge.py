#!/usr/bin/env python3
"""Build projectknowledge.md (narrative + live AWS inventory + source) and upload it to S3.
Runs after every `npm run deploy`. Aborts if anything that looks like a secret is found."""
import json
import os
import re
import sys
import time
from pathlib import Path

import boto3

ROOT = Path(__file__).resolve().parent.parent
REGION = "us-east-1"
STACKS = ["ClauseSchemaGuard", "ClauseSchemaGuardInsights"]
SOURCES = ["README.md", "package.json", "cdk.json", "bin/*.ts", "lib/*.ts", "lambda/*/*.py",
           "frontend/*.html", "frontend/*.js", "frontend/*.css", "insights/api/*.py",
           "insights/frontend/*.html", "insights/frontend/*.js", "scripts/*", "tests/*.py"]
SECRETS = {
    "AWS access key": r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b",
    "private key": r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
    "API key": r"\bsk-[A-Za-z0-9_-]{20,}",
    "JWT": r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
    "email address": r"\b[A-Za-z0-9._%+-]+@(?!example\.)[A-Za-z0-9-]+\.(?:com|net|org|io)\b",
}


def main():
    cfn = boto3.client("cloudformation", region_name=REGION)
    outputs = {}
    for stack in STACKS:
        desc = cfn.describe_stacks(StackName=stack)["Stacks"][0]
        outputs[stack] = {o["OutputKey"]: o["OutputValue"] for o in desc.get("Outputs", [])
                          if not o["OutputKey"].startswith("ExportsOutput")}
    bucket = outputs["ClauseSchemaGuardInsights"]["KnowledgeBucketName"]

    os.environ.update(AWS_DEFAULT_REGION=REGION, LOG_GROUPS="{}", STACKS=",".join(STACKS), KNOWLEDGE_BUCKET=bucket)
    sys.path.insert(0, str(ROOT / "insights" / "api"))
    import common  # the same inventory code the chatbot's live tool uses

    inv = common.inventory()
    now = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime())
    doc = [(ROOT / "knowledge" / "overview.md").read_text().rstrip(), "",
           f"## Resource inventory (read from CloudFormation {now})", "",
           f"- Total resources: {inv['totalResources']}",
           f"- Distinct resource types (both stacks): {inv['distinctResourceTypes']}",
           f"- AWS services: {', '.join(inv['awsServices'])}",
           "- Not in these stacks: the Route 53 hosted zone awsteach.com (existed beforehand) and the CDKToolkit "
           "bootstrap stack (staging bucket, image repository, deployment roles).", ""]
    for name, stack in inv["stacks"].items():
        doc += [f"### Stack {name}: {stack['resourceCount']} resources, {stack['distinctTypes']} types", "",
                "Outputs: " + json.dumps(outputs[name]), "", "| Type | Count |", "|---|---|"]
        doc += [f"| {t} | {n} |" for t, n in stack["countsByType"].items()]
        doc += ["", "| Logical ID | Type | Physical ID |", "|---|---|---|"]
        doc += [f"| {r['logicalId']} | {r['type']} | {r['physicalId'].replace('|', '/')} |" for r in stack["resources"]]
        doc.append("")

    doc += ["## Source code", ""]
    # The benchmark's reference answers are excluded so the models under test cannot read them.
    files = sorted({p for pattern in SOURCES for p in ROOT.glob(pattern)
                    if p.is_file() and p.name != "benchmark_set.py"})
    for path in files:
        doc += [f"### {path.relative_to(ROOT)}", "", "`````", path.read_text().rstrip(), "`````", ""]
    text = "\n".join(doc)

    for label, pattern in SECRETS.items():
        found = re.search(pattern, text)
        if found:
            line = text[:found.start()].count("\n") + 1
            sys.exit(f"ABORTED: possible {label} at line {line} of the generated file; nothing uploaded.")

    (ROOT / "knowledge" / "projectknowledge.md").write_text(text)
    boto3.client("s3", region_name=REGION).put_object(
        Bucket=bucket, Key="projectknowledge.md", Body=text.encode(), ContentType="text/markdown; charset=utf-8")
    print(f"Published s3://{bucket}/projectknowledge.md ({len(text):,} characters, {len(files)} source files)")


if __name__ == "__main__":
    main()
