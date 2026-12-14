# Raffle bot deployments

For Unraid bot updates, use `npm run deploy:dev` or `npm run deploy:production` as described in [DEPLOY.md](DEPLOY.md). The commands verify the new service and automatically remove the stopped container they replaced. Use the same workflow for configuration changes.

Keep the old container available until the replacement passes verification. Preserve database backups, images, volumes, wheel sessions and unrelated containers. Report cleanup failures separately from service health.
