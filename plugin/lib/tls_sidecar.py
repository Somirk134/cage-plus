#!/usr/bin/env python3
"""TLS 指纹 sidecar：用 curl_cffi 模拟 Chrome 指纹发请求，降低 Cloudflare 风控。

协议（从 stdin 读一行 JSON 配置，结果写到 stdout）：
  输入: {"method","url","headers","body","stream","timeout"}
  非流式输出: 一行 JSON {"status","headers","body"} 或 {"error"}
  流式输出:   第一行 JSON {"status","headers"}，随后是原始 body 字节流
"""
import sys
import json

try:
    from curl_cffi import requests as cffi_requests
except Exception as e:  # curl_cffi 未安装
    sys.stderr.write(f"curl_cffi 不可用: {e}\n")
    sys.exit(2)


def main():
    raw = sys.stdin.readline()
    if not raw:
        sys.exit(0)
    try:
        config = json.loads(raw)
    except Exception as e:
        print(json.dumps({"error": f"配置不是合法 JSON: {e}"}), flush=True)
        sys.exit(1)

    method = config.get("method", "GET")
    url = config["url"]
    headers = config.get("headers") or {}
    body = config.get("body")
    stream = bool(config.get("stream", False))
    timeout = float(config.get("timeout", 60))
    # curl_cffi 的 impersonate 参数模拟 Chrome 的 TLS/HTTP2 指纹
    impersonate = config.get("impersonate", "chrome")

    try:
        if stream:
            resp = cffi_requests.request(
                method, url, headers=headers, data=body,
                impersonate=impersonate, stream=True, timeout=timeout,
            )
            # 先输出状态行，Node 读这一行后开始消费 body 流
            print(json.dumps({"status": resp.status_code, "headers": dict(resp.headers)}), flush=True)
            for chunk in resp.iter_content(chunk_size=8192):
                if chunk:
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
        else:
            resp = cffi_requests.request(
                method, url, headers=headers, data=body,
                impersonate=impersonate, timeout=timeout,
            )
            print(json.dumps({
                "status": resp.status_code,
                "headers": dict(resp.headers),
                "body": resp.text,
            }), flush=True)
    except Exception as e:
        print(json.dumps({"error": str(e)}), flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
