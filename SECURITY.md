# Security

Please report vulnerabilities privately through **GitHub → Security → Report a vulnerability** on this repository rather than opening a public issue. Include steps to reproduce and the impact you expect. You'll get a response within a week.

Arrflix is self-hosted: each deployment's owner is responsible for keeping it updated and its secrets (API keys, owner login code) private. If a secret may have leaked, rotate it with the provider and update it with `npx wrangler secret put NAME` (or your `.env` for Docker).
