#!/usr/bin/env python3
"""First-time setup of model routing: deploy the default AppConfig parameters if nothing is deployed
yet, and measure the models if there are no measurements. Safe to run after every deploy: it never
overwrites weights that students have set."""
import json
import os
import sys
from pathlib import Path

import boto3
from botocore.config import Config

ROOT = Path(__file__).resolve().parent.parent
REGION = "us-east-1"

cfn = boto3.client("cloudformation", region_name=REGION)
out = {o["OutputKey"]: o["OutputValue"]
       for o in cfn.describe_stacks(StackName="ClauseSchemaGuardInsights")["Stacks"][0]["Outputs"]}
os.environ.update(AWS_DEFAULT_REGION=REGION, JOBS_TABLE=out["JobsTableName"],
                  APPCONFIG_APPLICATION=out["AppConfigApplicationId"],
                  APPCONFIG_ENVIRONMENT=out["AppConfigEnvironmentId"],
                  APPCONFIG_PROFILE=out["AppConfigProfileId"], APPCONFIG_STRATEGY=out["AppConfigStrategyId"])
sys.path.insert(0, str(ROOT / "insights" / "api"))
import routing  # noqa: E402

deployed = boto3.client("appconfig", region_name=REGION).list_deployments(
    ApplicationId=out["AppConfigApplicationId"], EnvironmentId=out["AppConfigEnvironmentId"])["Items"]
if not deployed:
    routing.save_config(routing.DEFAULTS, "initial parameters")
    print("AppConfig: deployed initial parameters", routing.DEFAULTS["weights"])
else:
    print("AppConfig: configuration already deployed, left unchanged")

if routing.load_benchmark() and "--measure" not in sys.argv:
    print("Benchmark: measurements exist (use --measure to redo)")
else:
    print("Benchmark: measuring all candidate models (a few minutes)...")
    client = boto3.client("lambda", region_name=REGION, config=Config(read_timeout=900, retries={"max_attempts": 0}))
    res = client.invoke(FunctionName=out["BenchmarkFunctionName"], Payload=json.dumps({"apply": True}))
    body = res["Payload"].read().decode()
    if res.get("FunctionError"):
        sys.exit("Benchmark failed: " + body[:1000])
    print(body)
