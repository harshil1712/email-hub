# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities through **GitHub Private
Vulnerability Reporting** via the repository's **Security** tab
(repository → **Security** → **Report a vulnerability**). This keeps
details confidential until a fix can be published.

**Do not disclose vulnerabilities in public issues, pull requests,
comments, or any other public channel.** Public disclosure risks
exploiting systems before a fix ships.

If private vulnerability reporting is not available for this
repository, do **not** include details in a public issue. Instead, open
a non-sensitive issue requesting a private contact channel, and the
maintainers will provide one.

## Scope

Email Hub authenticates requests inside the Worker and never trusts
unsigned routing metadata. The project stores secrets with Wrangler or
`.env` and keeps them out of the repository. Reports involving
authentication, token handling, email routing/signing, data isolation
across Product/Domain and mailbox boundaries, R2 attachments, or
secret management are treated as security-sensitive.

## What to include

When reporting, include a clear description of the issue, the affected
area, reproduction steps, and any impact assessment. Do not include
live credentials, secrets, or real user data.