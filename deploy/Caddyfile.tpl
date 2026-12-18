# 跟着辉哥学外语 · Caddy 配置模板
# 用途：为裸 IP 签发 Let's Encrypt 短期证书（shortlived，6 天），Caddy 自动续期，
#       并反向代理到本地后端 127.0.0.1:8002。
# 部署位置：/etc/caddy/Caddyfile
# 关键点：
#   1. default_sni —— 裸 IP 访问时客户端通常不发 SNI，不设置会导致 TLS 握手 internal error。
#   2. profile shortlived —— IP 证书必须使用短期 profile（有效期 6 天）。
#   3. disable_tlsalpn_challenge —— IP 证书仅支持 HTTP-01 挑战，必须关闭 ALPN。
#   4. 安全响应头 —— 在 Caddy 层统一下发，后端只监听回环，外部无法绕过。
#
# 占位符：__SERVER_IP__ 会被部署脚本替换成实际 IP。

{
	# 关键修复：裸 IP 访问时客户端通常不发送 SNI，指定默认 SNI 以正常返回 IP 证书
	default_sni __SERVER_IP__
}

# 主入口：HTTPS + IP 证书
__SERVER_IP__ {
	tls {
		issuer acme {
			profile shortlived
			disable_tlsalpn_challenge
		}
	}

	# ---------------- 安全响应头 ----------------
	#  · HSTS 对裸 IP 会被主流浏览器忽略（规范要求域名），保留是为了日后接入域名；
	#    真正拦住降级的是下面 80 / 8001 端口的强制跳转。
	#  · CSP 的 script-src 只允许 'self'：页面已把全部内联事件属性迁到
	#    data-act + 事件委托，因此可以安全地不加 'unsafe-inline'。
	#  · style-src 仍需 'unsafe-inline'：模板里还有若干行内 style 属性。
	#  · Permissions-Policy 必须放开 microphone=(self)，否则「开始跟读」拿不到麦克风。
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "strict-origin-when-cross-origin"
		Permissions-Policy "microphone=(self), camera=(), geolocation=(), payment=(), usb=()"
		Cross-Origin-Opener-Policy "same-origin"
		Cross-Origin-Resource-Policy "same-origin"
		Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self' blob: https://dict.youdao.com; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"
		# 去掉 Server 头：不暴露 Web 服务器与 Python 版本信息
		-Server
	}

	reverse_proxy 127.0.0.1:8002
}

# 旧 8001 地址平滑跳转到 HTTPS
:8001 {
	header {
		-Server
	}
	redir https://__SERVER_IP__{uri} permanent
}

# 80 端口同样强制跳到 HTTPS（避免用户手动敲 http:// 产生明文请求）
:80 {
	header {
		-Server
	}
	redir https://__SERVER_IP__{uri} permanent
}
