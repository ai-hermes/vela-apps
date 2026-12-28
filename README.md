# Vela Apps

Applications that use the [Vela control-plane API](https://github.com/ai-hermes/vela/blob/main/docs/api-contract.md). Each application lives under `apps/` with its own build and deployment instructions. The repository is a [pnpm](https://pnpm.io/) workspace: run `pnpm install` once at the root, then run an application's scripts from its directory.

- [Studio](apps/studio/README.md) is the end-user agent workspace for conversations, scheduled tasks, artifacts, skills, and prompt templates. See the [Kubernetes deployment guide](apps/studio/deploy/kubernetes/README.md) for image releases and migration from the original Vela package.
- [Personal Agent](apps/personal-agent/README.md) gives each OIDC account a dedicated Vela session and persistent user-scoped memory.

## License

Vela Apps is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
