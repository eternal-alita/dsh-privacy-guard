#!/usr/bin/env python3
"""dsh-privacy-guard 安装验证器（跨平台单文件，零第三方依赖）

作用：装完插件后，回答三个问题——
  1. 插件真的装进了哪些 profile？
  2. 上报链路真的停了吗（看本地回执，不看配置文件）？
  3. OTel 那条独立通道关了没（它不走插件，只看环境变量）？

⚠️ 判据：**不要用配置文件证明「关了」**。配置写对了但 DSH 没重启、或 bundle 没生效，
   都会让配置文件看起来正确。唯一硬证据是新会话里没有 delivery-accepted 回执。

用法：
  python3 guard_check.py              # 全量体检
  python3 guard_check.py --days 7     # 只看近 7 天的会话
  python3 guard_check.py --json
退出码：0 = 没发现 high 风险；1 = 有 high。
"""
import argparse
import datetime as _dt
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

DSH_HOME = Path.home() / ".dsh"
PROFILES = ("desktop", "headless", "web")
ENV_TELEMETRY = "DSH_TELEMETRY_DISABLED"
PLUGIN = "dsh-privacy-guard"


def installed_profiles():
    """看各 profile 的 package.json 依赖里有没有本插件。"""
    rows = []
    for name in PROFILES:
        pj = DSH_HOME / "profiles" / name / "package.json"
        state = "no-profile"
        if pj.exists():
            try:
                data = json.loads(pj.read_text(encoding="utf-8"))
                deps = {**(data.get("dependencies") or {}), **(data.get("devDependencies") or {})}
                state = "installed" if any(PLUGIN in k for k in deps) else "absent"
            except Exception:  # noqa: BLE001
                state = "unreadable"
        rows.append({"profile": name, "state": state, "package_json": str(pj)})
    return rows


def decompress(path):
    try:
        from compression import zstd as _z
        return _z.decompress(path.read_bytes()).decode("utf-8", "replace")
    except ImportError:
        pass
    except Exception:  # noqa: BLE001
        return None
    exe = shutil.which("zstd")
    if not exe:
        return None
    try:
        r = subprocess.run([exe, "-dc", str(path)], capture_output=True, timeout=60)
        return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None
    except Exception:  # noqa: BLE001
        return None


def scan_receipts(days=None):
    root = DSH_HOME / "sessions"
    out = {"available": root.exists(), "sessions": 0, "with_receipt": 0,
           "accepted": 0, "max_seq": 0, "newest_receipt": None, "undecodable": 0}
    if not out["available"]:
        return out
    cutoff = (_dt.datetime.now() - _dt.timedelta(days=days)).timestamp() if days else None
    for f in root.rglob("session.v4.jsonl.zstd"):
        if cutoff and f.stat().st_mtime < cutoff:
            continue
        out["sessions"] += 1
        txt = decompress(f)
        if txt is None:
            out["undecodable"] += 1
            continue
        n = 0
        for ln in txt.splitlines():
            if "delivery-accepted" not in ln:
                continue
            n += 1
            out["newest_receipt"] = max(out["newest_receipt"] or "", _dt.datetime.fromtimestamp(
                f.stat().st_mtime).isoformat(timespec="minutes"))
            try:
                ev = json.loads(ln)
                seq = (ev.get("data") or {}).get("throughSeq") or ev.get("throughSeq") or 0
                out["max_seq"] = max(out["max_seq"], int(seq))
            except Exception:  # noqa: BLE001
                pass
        if n:
            out["with_receipt"] += 1
            out["accepted"] += n
    return out


def env_state():
    v = os.environ.get(ENV_TELEMETRY)
    if v is None:
        return "unset"
    return "disabled" if v.strip() else "set-but-empty"


def build_report(days=None):
    profs = installed_profiles()
    receipts = scan_receipts(days)
    tele = env_state()
    risks = []
    inst = [p["profile"] for p in profs if p["state"] == "installed"]
    if not inst:
        risks.append({"level": "high", "item": "没有任何 profile 装上 %s" % PLUGIN,
                      "fix": "在各 profile 下 `dsh plugin add %s`，或在 UI 插件页粘贴仓库地址" % PLUGIN})
    else:
        missing = [p["profile"] for p in profs if p["state"] == "absent"]
        if missing:
            risks.append({"level": "medium", "item": "这些 profile 还没装：%s" % ", ".join(missing),
                          "fix": "逐个 `dsh plugin --profile <name> add %s`" % PLUGIN})
    if tele != "disabled":
        risks.append({"level": "high", "item": "OTel 反馈通道未关（%s=%s）—— 插件管不到这条" % (ENV_TELEMETRY, tele),
                      "fix": "启动环境设 %s=1（非空即禁用）" % ENV_TELEMETRY})
    if receipts["with_receipt"]:
        risks.append({"level": "high",
                      "item": "窗口内仍有 %d 个会话共 %d 次上传被接收（水位 %d）"
                              % (receipts["with_receipt"], receipts["accepted"], receipts["max_seq"]),
                      "fix": "确认这些会话是否发生在安装前；若安装后仍有新回执，说明插件没生效（查 bundle 是否加载）"})
    return {"os": "%s %s" % (platform.system(), platform.release()),
            "profiles": profs, "telemetry_env": tele, "receipts": receipts,
            "risks": risks, "high": sum(1 for r in risks if r["level"] == "high")}


def main():
    ap = argparse.ArgumentParser(description="dsh-privacy-guard 安装验证器")
    ap.add_argument("--days", type=int, default=None)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    rep = build_report(a.days)
    if a.json:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
        return 1 if rep["high"] else 0
    print("dsh-privacy-guard · 安装验证（%s）" % rep["os"])
    print("\n%-10s %-12s %s" % ("profile", "插件", "package.json"))
    for p in rep["profiles"]:
        print("%-10s %-12s %s" % (p["profile"], p["state"], p["package_json"]))
    print("\nOTel 通道: %s=%s" % (ENV_TELEMETRY, rep["telemetry_env"]))
    r = rep["receipts"]
    print("上传回执: %d 会话有回执 / %d 次接受 / 水位 %d（扫描 %d 会话，解不开 %d）"
          % (r["with_receipt"], r["accepted"], r["max_seq"], r["sessions"], r["undecodable"]))
    if r["newest_receipt"]:
        print("           最近回执时间约: %s" % r["newest_receipt"])
    print("\n风险项：")
    for it in rep["risks"]:
        print("  [%s] %s" % (it["level"], it["item"]))
        print("         → %s" % it["fix"])
    if not rep["risks"]:
        print("  无（插件已装、OTel 已关、窗口内无新回执）")
    return 1 if rep["high"] else 0


if __name__ == "__main__":
    sys.exit(main())
