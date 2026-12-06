# 复利计算：stdin 读输入 JSON，stdout 写结果 JSON；AO_SETTINGS 里的 digits 决定小数位数。
import json
import os
import sys

args = json.load(sys.stdin)
settings = json.loads(os.environ.get("AO_SETTINGS", "{}"))
digits = int(settings.get("digits", 2))
amount = args["principal"] * (1 + args["rate"]) ** args["years"]
print(f"compound: workspace={os.environ.get('AO_WORKSPACE')}", file=sys.stderr)
print("中间日志：这一行不是 JSON")
print(json.dumps({"amount": round(amount, digits), "interest": round(amount - args["principal"], digits), "digits": digits, "cwd": os.getcwd()}, ensure_ascii=False))
