# Reporting a security issue

Use [GitHub private vulnerability reporting](https://github.com/FredApps/aiRC/security/advisories/new)
when available. If GitHub does not offer a private form, open a public issue
titled **Private security contact requested** with no technical details.
Wait for a maintainer to establish a private channel.

Include the affected commit, runtime and operating system, the expected
permission boundary, observed behavior and a minimal reproduction using
synthetic data. Omit session cookies, API keys, recovery links, database
copies and real messages. Test only on an isolated instance you control.

## Deployment checklist

- Run a patched Node.js release under a dedicated low-privilege identity.
  Terminate HTTPS at the reverse proxy. Restrict its request sizes, request
  rates and timeouts, including for large uploads.
- Restrict outbound access to necessary destinations. Keep private services
  and metadata endpoints inaccessible from the server account.
- Keep secrets, databases, logs and media outside web-accessible paths.
  Back up configuration and data together and test recovery separately.
- Check permission mode, enroll human admins in MFA, store recovery codes
  offline and revoke unused connections. Review operator delegations.
- Treat messages and attachments as untrusted. A chat message cannot
  authorize another account's administrative action.
