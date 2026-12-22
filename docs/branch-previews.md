# Branch previews

A fork recipe creates one preview App per branch of an existing repository. For example, include `web` and `db` for pull requests, or save another recipe that also runs `worker`. Different recipes create different previews even for the same branch.

New previews with the default `nip.io` domain use `{branch}.{repo}x.{ip}.nip.io` for the main web Service and `{service}.{branch}.{repo}x.{ip}.nip.io` for other public Services. The `x` is literal. Names are converted to DNS labels, and HalfCloud adds a short suffix to the branch label if an address is already in use. Existing previews keep their URLs.

From a verified Git App, select **Create branch recipe** to start in chat. HalfCloud reuses the saved build and readiness settings for every Service, reads the source environment when a preview is created, and rewrites recognized private Service hostnames, aliases, and addresses to the preview network. It also replays the successful initialization commands recorded before the first verified deployment. For older deployments where those commands were not recorded, chat checks the repository's startup and deployment documentation and asks about any unresolved choice, such as optional demo data. Review the plan in chat before saving. To keep an existing deployment token, tell chat to replace the matching recipe instead of creating a new one.

## Create a recipe

1. For manual setup, use **Settings → API access → New recipe**. The selected Services must be running, with at least one built from Git. If needed, ask HalfCloud to prepare and verify the source App's [update recipes](operating-applications.md) first.
2. Select the Services and their dependencies. Private DNS names stay the same within the preview network. Published web ports get new public HTTPS addresses. Custom domains, domain passwords, source data and webhooks are not copied. Read-only configuration mounts are unsupported.
3. Leave **Copy environment from the source App** selected to use the deployed Services' environment, including protected values. You can add per-Service `KEY=value` overrides when a preview needs different settings. Use inheritance for branches you trust: their code can read inherited secrets, and any external endpoints still refer to the same external systems.
4. Optionally choose a Service to seed the database, e.g. `npm run db:seed` from `web`. Use a JSON argument array for arguments containing spaces. Commands run directly without shell expansion in a temporary container with the Service's environment and mounts. A Git Service uses the preview network; a supporting Service shares its running container's network so database clients can use localhost. The timeout is five minutes.
5. Set the **Preview lifetime** in hours (default **24**, range **1–720**). Enter a branch such as `feature/checkout` and choose **Save and deploy branch**, or leave the branch blank to save for later. Once saved, you can also ask chat to deploy a branch with that recipe.

HalfCloud rewrites inherited HTTP(S) URLs on selected source domains to the corresponding preview URLs. When an official PostgreSQL image is selected, HalfCloud initializes its fresh database with a separate password by default, even if the recipe does not copy the source environment. It uses the password in inherited PostgreSQL URLs and `DB_*` or `PG*` settings for the initialized user when they point to that selected Service. Explicit credentials or password-file settings take precedence. Each new preview with inheritance on reads the then-current source environment; later deploys to the same preview keep its settings and data.

Older recipes keep their existing behavior. In **Settings → API access**, choose the recipe and select **Copy source environment for new previews** to enable it without replacing its token. This applies when creating a preview, including retrying a branch whose failed preview was cleaned up.

Example with inheritance off, for a PostgreSQL Service named `db`:

```dotenv
POSTGRES_USER=preview
POSTGRES_DB=preview
POSTGRES_PASSWORD={{secret:db}}
```

For `web` (and `worker` if needed):

```dotenv
DATABASE_URL=postgresql://preview:{{secret:db}}@db:5432/preview
APP_URL={{url:web}}
```

Each `{{secret:name}}` generates a fresh random value shared by all references to that name in one preview. `{{url:web}}` resolves to the managed HTTPS URL of the selected `web` Service.

## Automate pull requests

Under **Settings → API access**, pick the recipe and click **Create token**. Copy the token when shown. In the source repository's **Settings → Secrets and variables → Actions**, set:

- Repository secret `HALFCLOUD_TOKEN`: the token for this recipe.
- Repository variable `HALFCLOUD_URL`: the HalfCloud dashboard origin, e.g. `https://halfcloud.example.com`.

Copy [preview.yml](examples/preview.yml) into `.github/workflows/preview.yml` in that repository. Create a GitHub label named `HALFCLOUD_PREVIEW`, then add it to a pull request to deploy its head branch. New commits redeploy the preview while the PR has the label. After every successful run, including the first, the workflow posts the deployed commit and any public preview URLs in a PR comment. Removing the label stops future automatic deploys; the existing preview expires as usual. The workflow serializes runs per PR and skips PRs from external forks. HalfCloud fetches the branch tip itself; no checkout or AI call is required in Actions.

Equivalent request:

```sh
curl --fail-with-body "$HALFCLOUD_URL/api/deploy" \
  -H "Authorization: Bearer $HALFCLOUD_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"branch":"feature/checkout"}'
```

`POST /api/deploy` accepts only `branch`. The token selects the repository and recipe. It cannot change configuration, choose a command, or access other dashboard endpoints. HalfCloud stores the token hash and supports immediate rotation and revocation. A successful response waits for deployment and includes `appId`, `branch`, `commit`, `created`, `updated`, `expiresAt` (UTC), and `urls`. An unchanged commit returns `updated: false` and still renews the lifetime. Expect HTTP 400 for invalid input, 401 for invalid tokens, 409 for conflicts such as concurrent deployments of the same preview, and 502 for a failed rollout.

The workflow logs the HTTP status, duration, and the diagnostic summary if HalfCloud returns one. A proxy can also return 502, so the status alone does not identify the cause. Ask HalfCloud chat to **inspect the preview deployment** by the deployment ID shown in CI, or by branch if CI did not get an ID. HalfCloud keeps recent diagnostic summaries even when a failed preview is cleaned up. VPS operators can also search `journalctl -u halfcloud.service` for `[preview:<deployment-id>]`. Raw build output, credentials, and container logs are not sent to GitHub or stored in the diagnostic history.

Once a new preview answers locally, HalfCloud gives its new public HTTPS route up to two minutes to become reachable. Failed checks retain the hostname, container state, local and public HTTP status if available, and a sanitized DNS, TLS, timeout, or connection failure classification.

For recognized PostgreSQL Services, HalfCloud checks that the database is accepting TCP connections before running migrations or the optional seed. If a seed requires tables that the App normally creates in its startup command, configure a pre-deploy migration or run the migration before the seed in that recipe. Failed preview initialization commands retain their exit code and recognized failure category.

You can ask HalfCloud chat to prepare the schema before an existing preview seed. Review and approve the exact commands in chat. They run on the recipe's seed Service after any saved pre-deploy commands and before the existing seed, only when creating a new preview. The recipe keeps its GitHub token.

## What gets reused

Saving snapshots the selected Services' verified build files, readiness paths, deployment strategies, migrations, and supporting image IDs. Keep those supporting images available locally. Private GitHub previews use the source App's read-only deploy key. The first deployment builds the selected Git Services, starts dependencies on fresh storage, checks their running state and Docker health checks, runs saved migrations, seeds once, then starts and verifies the Git Services. For databases without a health check, make the migration or seed command wait for database readiness.

Later pushes use the preview's normal deterministic Git updater. They retain its URLs, environment and data. If you change the preview's Service selection or verified build settings manually, the recipe will refuse to update it. A failed initial deployment attempts to clean up the incomplete preview. If an interruption leaves an incomplete App, delete it before retrying. Failed updates use the normal recovery process; database changes are not rolled back.

## Expiration

Change an existing recipe's lifetime in **Settings → API access** or ask HalfCloud chat to change it. New previews use the new lifetime immediately; existing previews use it after their next successful deployment. The deployment token stays the same.

Each successful deployment resets the timer. Failed deployments do not renew it. HalfCloud checks expiry at startup and about once per minute, and lets in-progress deployments finish. On expiration it removes the preview's containers, routes, network, checkout, and data. Incomplete cleanup is retried on the next check. The source App, recipe, and token stay available. A later deployment of the same branch creates a fresh preview and runs any seed again.

Previews created before expiration was introduced get 24 hours from the first expiration check. Closing a PR does not immediately remove its preview. Deleting a recipe revokes its token and leaves its previews running until their deadlines. Deleting the source removes its recipes and its deploy key, so private previews can no longer fetch updates.
