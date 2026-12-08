"""FastPass 무인 부하 테스트의 최종 비용 안전장치.

EventBridge Scheduler가 컨트롤러 마감 시각 + 2시간에 한 번 호출하고, 컨트롤러의
teardown이 terraform destroy 뒤 남은 자원을 발견했을 때도 호출한다. 태그
Project=fast_pass가 붙은 과금 자원(EC2, ALB, RDS, ElastiCache, EIP)을 지운다.
Terraform 상태와 무관하게 동작하므로 남는 VPC·보안 그룹·IAM 같은 무료 자원은
지우지 않는다.
"""

import datetime
import json
import os

import boto3
from botocore.exceptions import ClientError

TAG_KEY = "Project"
TAG_VALUE = os.environ.get("PROJECT_TAG", "fast_pass")


def _tagged(tags):
    return any(t.get("Key") == TAG_KEY and t.get("Value") == TAG_VALUE for t in tags or [])


def _try(report, label, fn, **kwargs):
    try:
        fn(**kwargs)
        report["deleted"].append(label)
    except ClientError as error:
        report["errors"].append(f"{label}: {error.response['Error'].get('Code')}")


def handler(event, context):
    event = event or {}
    exclude = set(event.get("excludeInstanceIds") or [])
    report = {
        "runId": event.get("runId"),
        "reason": event.get("reason", "manual"),
        "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "deleted": [],
        "errors": [],
    }

    ec2 = boto3.client("ec2")
    instance_ids = []
    for page in ec2.get_paginator("describe_instances").paginate(
        Filters=[
            {"Name": f"tag:{TAG_KEY}", "Values": [TAG_VALUE]},
            {"Name": "instance-state-name", "Values": ["pending", "running", "stopping", "stopped"]},
        ]
    ):
        for reservation in page["Reservations"]:
            for instance in reservation["Instances"]:
                if instance["InstanceId"] not in exclude:
                    instance_ids.append(instance["InstanceId"])
    if instance_ids:
        _try(report, f"ec2:{','.join(instance_ids)}", ec2.terminate_instances, InstanceIds=instance_ids)

    elb = boto3.client("elbv2")
    load_balancers = [lb["LoadBalancerArn"] for page in elb.get_paginator("describe_load_balancers").paginate()
                      for lb in page["LoadBalancers"]]
    for index in range(0, len(load_balancers), 20):
        for description in elb.describe_tags(ResourceArns=load_balancers[index:index + 20])["TagDescriptions"]:
            if _tagged(description["Tags"]):
                _try(report, f"alb:{description['ResourceArn']}", elb.delete_load_balancer,
                     LoadBalancerArn=description["ResourceArn"])
    target_groups = [tg["TargetGroupArn"] for page in elb.get_paginator("describe_target_groups").paginate()
                     for tg in page["TargetGroups"]]
    for index in range(0, len(target_groups), 20):
        for description in elb.describe_tags(ResourceArns=target_groups[index:index + 20])["TagDescriptions"]:
            if _tagged(description["Tags"]):
                # 삭제 직후의 ALB가 아직 참조 중이면 실패할 수 있다. 무료 자원이라 다음 호출에 맡긴다.
                _try(report, f"tg:{description['ResourceArn']}", elb.delete_target_group,
                     TargetGroupArn=description["ResourceArn"])

    rds = boto3.client("rds")
    for page in rds.get_paginator("describe_db_instances").paginate():
        for db in page["DBInstances"]:
            if db.get("DBInstanceStatus") == "deleting" or not _tagged(db.get("TagList")):
                continue
            _try(report, f"rds:{db['DBInstanceIdentifier']}", rds.delete_db_instance,
                 DBInstanceIdentifier=db["DBInstanceIdentifier"], SkipFinalSnapshot=True,
                 DeleteAutomatedBackups=True)

    cache = boto3.client("elasticache")
    for page in cache.get_paginator("describe_replication_groups").paginate():
        for group in page["ReplicationGroups"]:
            if group.get("Status") == "deleting":
                continue
            tags = cache.list_tags_for_resource(ResourceName=group["ARN"]).get("TagList", [])
            if _tagged(tags):
                _try(report, f"redis:{group['ReplicationGroupId']}", cache.delete_replication_group,
                     ReplicationGroupId=group["ReplicationGroupId"], RetainPrimaryCluster=False)

    for address in ec2.describe_addresses(
        Filters=[{"Name": f"tag:{TAG_KEY}", "Values": [TAG_VALUE]}]
    )["Addresses"]:
        if not address.get("AssociationId"):
            _try(report, f"eip:{address['AllocationId']}", ec2.release_address,
                 AllocationId=address["AllocationId"])

    report["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    body = json.dumps(report, ensure_ascii=False, indent=2)
    print(body)

    bucket = os.environ.get("RESULTS_BUCKET")
    if bucket:
        key = f"runs/{report['runId'] or 'unknown'}/killswitch-{report['finishedAt'].replace(':', '')}.json"
        try:
            boto3.client("s3").put_object(Bucket=bucket, Key=key, Body=body.encode(),
                                          ContentType="application/json", ServerSideEncryption="AES256")
        except ClientError as error:
            print(f"report upload failed: {error}")
    topic = os.environ.get("TOPIC_ARN")
    if topic and report["deleted"]:
        try:
            boto3.client("sns").publish(
                TopicArn=topic,
                Subject="FastPass kill switch deleted resources",
                Message=body[:200000],
            )
        except ClientError as error:
            print(f"notify failed: {error}")
    return report
