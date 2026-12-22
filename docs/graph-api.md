# Run the graph API with systemd

Use this guide to serve a private, searchable snapshot of a ToastStunt checkpoint. The graph works without a running MOO connection. Clients query the snapshot over HTTP. They never need filesystem access to the checkpoint or SQLite database.

| Where | What runs |
| --- | --- |
| Graph host, usually the checkpoint host | A timer starts a one-shot refresh. A separate API service reads the last published SQLite file on `127.0.0.1:8788`. |
| MCP host, possibly the same machine | `moo-mcp` or another server calls the API. On separate hosts an optional SSH service forwards local port `18788` to the graph host. |

For an existing installation, skip to [connect the client](#connect-the-client), [monitor the services](#monitor-the-services) or [upgrade](#upgrade). See the [HTTP contract](../README.md#http-contract) for all eight queries. The separate web report app on port 8787 does not provide this API.

## 1. Prepare the graph host

The examples use Linux with systemd, Bash, Git, Node.js 22.13 or newer with `node:sqlite`, npm, a native build toolchain, `flock`, curl and jq. Use a maintained Node release. On Debian or Ubuntu you can install the support tools with the following command.

```bash
sudo apt-get update
sudo apt-get install -y git build-essential python3 util-linux curl jq
```

Install Node and npm using your normal distribution or version manager. Verify the runtime and build the application from source as the existing MOO account (called `moo` in the examples). The commands assume a fresh install. Before copying them, substitute your login name and home directory for `moo` and `/home/moo`. If you already have a checkout, use [the upgrade steps](#upgrade).

```bash
command -v node
node --version
node -e "require('node:sqlite')"
npm --version
git clone https://github.com/SindomeCorp/moo-code-graph.git /home/moo/moo-code-graph
cd /home/moo/moo-code-graph
npm ci
npm run build
```

### Choose the account and paths

The example services use these defaults. Use absolute paths and change them consistently in the units and commands.

| Setting | Default |
| --- | --- |
| Existing MOO user and group | `moo` |
| Built checkout | `/home/moo/moo-code-graph` |
| Node executable in **both** services | `/usr/bin/node` |
| Completed checkpoint in the refresh service | `/home/moo/toaststunt/db/world.db.new` |
| Private state directory | `/var/lib/moo-graph` |

The quickest setup uses the existing MOO account. Run these commands as that user with sudo access or have an administrator run the privileged steps. Replace `moo` with the real account and group (`id -un`, `id -gn`). Replace the example checkpoint with the path the MOO server publishes **after** a completed save. A name ending in `.new` is only an example. Never point the refresh at a file still being written.

```bash
sudo install -d -o moo -g moo -m 0700 /var/lib/moo-graph
```

**Using nvm.** Run `command -v node` as the MOO account. Replace `/usr/bin/node` in the commands below and in both service files with that absolute path, for example `/home/moo/.nvm/versions/node/v26.12.1/bin/node`. Systemd does not load your interactive shell. Check both units again after upgrading Node. Keep state outside the home directory because the services mount home directories read-only.

**Optional dedicated account.** To isolate the graph from the MOO account, create a service user instead and give it only a readable checkout, runtime and finished checkpoint. A system-wide Node installation, checkout under `/opt/moo-code-graph` and checkpoint under `/srv/moo/current.db` simplify access. Adjust `User`, `Group`, `WorkingDirectory`, `ExecStart` and the commands below accordingly.

```bash
sudo useradd --system --user-group --home-dir /var/lib/moo-graph --no-create-home --shell /usr/sbin/nologin moo-graph
sudo install -d -o moo-graph -g moo-graph -m 0700 /var/lib/moo-graph
```

Grant the dedicated account read access to the checkpoint and traversal access to its parent directories. Use a group or ACL policy that survives checkpoint replacement. Alternatively publish a private read-only copy by writing a temporary file and renaming it on the same filesystem.

Test access as the runtime user before installing anything else. A dedicated user must also be able to traverse the built checkout and read its dependencies.

```bash
cd /home/moo/moo-code-graph
sudo -u moo test -r /home/moo/toaststunt/db/world.db.new
sudo -u moo /usr/bin/node dist/cli.js sqlite refresh --help
df -h /var/lib/moo-graph
free -h
```

## 2. Generate one key and install the units

Treat the API key like access to the entire source tree. Snapshot data includes private verb code. The API uses one shared bearer key, independent of MOO permissions. Keep credentials and state outside repositories. Reuse an existing key on upgrades. The generator refuses to overwrite an existing file.

```bash
cd /home/moo/moo-code-graph
sudo -u moo /usr/bin/node dist/cli.js keygen --out /var/lib/moo-graph/graph.key
sudo stat -c '%U %G %a %n' /var/lib/moo-graph/graph.key
```

Expect mode `600` and the runtime account as owner. The graph host uses three [example units](../examples/systemd). Install only these three here. The optional tunnel is a user service on the MCP host.

```bash
sudo install -m 0644 examples/systemd/moo-graph-{api.service,refresh.service,refresh.timer} /etc/systemd/system/
sudoedit /etc/systemd/system/moo-graph-api.service /etc/systemd/system/moo-graph-refresh.service
```

Check the [paths above](#choose-the-account-and-paths), especially the checkpoint and both Node paths. The [API unit](../examples/systemd/moo-graph-api.service) runs with a read-only filesystem view. Only the [refresh unit](../examples/systemd/moo-graph-refresh.service) needs write access to the state directory.

The refresh example starts with a 256 MiB V8 old-generation limit and a 45-minute timeout. The total process can use more memory. Test the first build when you have headroom for the MOO and other services. Budget disk for the live file, temporary extraction and replacement index at the same time. Adjust the heap and timeout if needed. For a hard ceiling on a shared host, test a systemd `MemoryMax=` appropriate for the measured peak and available RAM.

## 3. Build once before starting the API

```bash
sudo systemd-analyze verify /etc/systemd/system/moo-graph-{api.service,refresh.service,refresh.timer}
sudo systemctl daemon-reload
sudo systemctl start moo-graph-refresh.service
sudo systemctl show moo-graph-refresh.service -p Result -p ExecMainStatus -p MemoryPeak
sudo -u moo /usr/bin/node dist/cli.js sqlite status /var/lib/moo-graph/current.sqlite
```

The start command waits for the one-shot build. Check for `Result=success`, `ExecMainStatus=0`, the expected checkpoint timestamp, plausible counts and zero parse errors. A successful one-shot unit normally returns to `inactive (dead)`. If it failed, [inspect the journal](#monitor-the-services) before proceeding. The API checks the database at startup.

```bash
sudo systemctl enable --now moo-graph-api.service
sudo systemctl enable --now moo-graph-refresh.timer
sudo systemctl status moo-graph-api.service moo-graph-refresh.timer --no-pager
sudo systemctl list-timers --all moo-graph-refresh.timer
```

The [timer](../examples/systemd/moo-graph-refresh.timer) checks every quarter hour, with a 30-second accuracy window. It catches up after downtime. The timer never creates a MOO checkpoint. A check skips an unchanged timestamp when the indexer version matches and the last parse was clean. It rejects older checkpoints. A successful build publishes the new file atomically. The next API request opens it automatically. If extraction fails, the input changes during extraction or a parser error occurs, the old snapshot remains in use.

Run one scheduler per output. Disable any old cron entry. The refresh unit uses the same non-blocking lock for each build. To check immediately, run `sudo systemctl start moo-graph-refresh.service`. To change the schedule, edit `OnCalendar=` in the installed timer, check the expression with `systemd-analyze calendar '*-*-* *:00/15:00'`, run `sudo systemctl daemon-reload` and restart the timer.

## 4. Test the local API

Check the unauthenticated response first. Expect HTTP 401. Then send a bearer header through standard input to keep the key out of command arguments. Do not enable shell tracing or verbose HTTP logs when handling the key.

```bash
base=http://127.0.0.1:8788
curl -sS -o /dev/null -w '%{http_code}\n' "$base/v1/status"
sudo -u moo sed 's/^/Authorization: Bearer /' /var/lib/moo-graph/graph.key |
  curl -fsS -H @- "$base/v1/status" |
  jq '{snapshot, verbs: .counts.verbs, objects: .counts.objects}'
```

Compare `snapshot.checkpoint_mtime` with the checkpoint's modification time. `snapshot.exported_at` tells you when the export ran. A recent export can still contain old data.

## Connect the client

Pick **one** connection path. In every case configure the MCP process with the base URL, without `/v1`, and a local copy of the same bearer key. Do not expose port 8788 or the separate reports UI to the network.

| Connection | MCP setting |
| --- | --- |
| [Same host](#same-host) | `MOO_CODE_GRAPH_URL=http://127.0.0.1:8788` |
| [Persistent SSH tunnel](#persistent-ssh-tunnel) | `MOO_CODE_GRAPH_URL=http://127.0.0.1:18788` |
| [HTTPS with nginx](#https-with-nginx) | `MOO_CODE_GRAPH_URL=https://graph.example.org` |

### Same host

If MCP runs as the graph user, use `MOO_CODE_GRAPH_API_KEY_FILE=/var/lib/moo-graph/graph.key`. If it runs as another user, give that account a private copy. For an MCP user and group named `mcp`, run the following as an administrator.

```bash
sudo install -d -o mcp -g mcp -m 0700 /home/mcp/.config/moo-graph
sudo install -o mcp -g mcp -m 0600 /var/lib/moo-graph/graph.key /home/mcp/.config/moo-graph/graph.key
```

### Persistent SSH tunnel

On the **MCP host**, use the Linux account that will own the tunnel. Install an OpenSSH client and arrange SSH access to the graph host. This example assumes the graph account can read the key. Use your existing identity or a dedicated SSH key. An unattended service needs non-interactive authentication. Keep SSH credentials separate from the graph bearer key.

Add a host alias to `~/.ssh/config`. Substitute your host, login and identity file.

```sshconfig
Host moo-graph-host
    HostName graph-host.example.org
    User moo
    IdentityFile ~/.ssh/graph_tunnel
    IdentitiesOnly yes
```

Verify the host's SSH fingerprint with its administrator through a trusted channel before accepting it on the first connection. Test a foreground connection. If the SSH account is restricted to forwarding, use the administrator or secret manager to deliver the bearer key.

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:18788:127.0.0.1:8788 moo-graph-host
```

In a second terminal, expect 401 from `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18788/v1/status`. Stop the foreground tunnel with Ctrl+C before starting its service. The remote SSH server must allow local forwarding to `127.0.0.1:8788`.

For an account with permission to copy the graph key, run these commands as the MCP user on the MCP host. For HTTPS you can use the same secure transfer method with an authorized SSH host or provision the key via a secret manager.

```bash
umask 077
install -d -m 0700 "$HOME/.config/moo-graph"
scp moo-graph-host:/var/lib/moo-graph/graph.key "$HOME/.config/moo-graph/graph.key"
chmod 0600 "$HOME/.config/moo-graph/graph.key"
```

Install the [user service](../examples/systemd/moo-graph-tunnel.service) from a copy of this repository on the MCP host. You only need that one file. It uses the SSH alias above. To keep the tunnel running after logout and start it at boot, enable lingering for its owner if permitted on your host.

```bash
install -d -m 0700 "$HOME/.config/systemd/user"
install -m 0644 examples/systemd/moo-graph-tunnel.service "$HOME/.config/systemd/user/"
sudo loginctl enable-linger "$(id -un)"
systemctl --user daemon-reload
systemctl --user enable --now moo-graph-tunnel.service
systemctl --user status moo-graph-tunnel.service --no-pager
journalctl --user -u moo-graph-tunnel.service -n 30 --no-pager
```

A running SSH process alone cannot confirm that the remote API is available. Test the forwarded URL with authentication below. See [OpenSSH forwarding options](https://man.openbsd.org/ssh_config.5#ExitOnForwardFailure) and [loginctl](https://man7.org/linux/man-pages/man1/loginctl.1.html).

### HTTPS with nginx

Use this option when the MCP host can reach TCP 443 on the graph host. The [nginx virtual host](../examples/nginx/moo-graph.conf) terminates TLS and forwards only `/v1/` to the loopback API. It forwards the caller's Authorization header. The graph still authenticates every request.

1. Point `graph.example.org` at your proxy host using your own domain. Use a DNS record reachable by the MCP host. The example runs nginx on the graph host.
2. Install nginx. Obtain a certificate for your hostname and its matching private key from an approved CA. Configure renewal to reload nginx after successful renewal. If using a private CA, add its root certificate to the MCP runtime's trust store. For Node, you can set `NODE_EXTRA_CA_CERTS` to the absolute path of its PEM file before startup.
3. Allow inbound TCP 443 only from trusted clients. Replace `192.0.2.10` in the example with the MCP host's source address as seen by nginx. Add a separate `allow` line per additional trusted address above `deny all`. The example assumes a direct connection to nginx.
4. Replace the example domain and both certificate paths. Keep the private key accessible only to the nginx master and the certificate manager. Avoid logging request headers or request bodies.

On Debian or Ubuntu, from the graph checkout, use the following commands with nginx's standard `conf.d/*.conf` include.

```bash
sudo apt-get install -y nginx
sudo install -m 0644 examples/nginx/moo-graph.conf /etc/nginx/conf.d/moo-graph.conf
sudoedit /etc/nginx/conf.d/moo-graph.conf
sudo nginx -t && sudo systemctl enable --now nginx && sudo systemctl reload nginx
```

From the permitted MCP host, check that `https://graph.example.org/v1/status` returns 401 without a key and 200 with it. Other paths on this virtual host return 404. Verify the hostname and chain with normal TLS checks enabled. Use the final HTTPS URL directly because the MCP client rejects redirects. If using a private CA with curl, supply `--cacert /path/to/ca.pem`. A 403 usually means the address rule excluded the client, and a 502 usually means nginx cannot reach the local service.

See the nginx references for [HTTPS configuration](https://nginx.org/en/docs/http/configuring_https_servers.html), [proxying requests](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) and [address restrictions](https://nginx.org/en/docs/http/ngx_http_access_module.html).

### Verify from the MCP host

Run as the MCP user. Substitute your URL and key path. Use a named verb that exists in your own database for the POST check. The quotes around JSON keep Bash from expanding MOO symbols.

```bash
export MOO_CODE_GRAPH_URL=http://127.0.0.1:18788
export MOO_CODE_GRAPH_API_KEY_FILE="$HOME/.config/moo-graph/graph.key"

graph_request() {
  sed 's/^/Authorization: Bearer /' "$MOO_CODE_GRAPH_API_KEY_FILE" |
    curl -fsS -H @- -H 'Content-Type: application/json' "$MOO_CODE_GRAPH_URL/v1/$1" "${@:2}"
}

graph_request status | jq '{snapshot, graph_version, extractor_version, operations, capabilities, checkpoint_age_seconds, index_age_seconds}'
graph_request callers --data '{"target":"$string_utils:trim","limit":3}' | jq '.results'
```

For **moo-mcp**, put the two settings in the MCP process environment or its private `.env` file using an absolute key path. Restart the MCP process, reconnect clients and run `code_graph_status`. All eight tools are available with every profile. Follow the [MCP setup and verification guide](https://github.com/SindomeCorp/moo-mcp/blob/main/docs/code-graph.md) for stdio and shared HTTP.

For **another MCP server**, use the [JavaScript example](https://github.com/SindomeCorp/moo-mcp/blob/main/examples/graph-server.mjs) or implement the [HTTP contract](../README.md#http-contract). The graph URL speaks HTTP JSON. A client that expects the Model Context Protocol connects to the MCP server.

## Monitor the services

The API restarts after failures, subject to the configured start limit. A failed refresh is retried at the next timer event. These units supervise processes. They cannot tell whether the MOO has stopped publishing checkpoints.

```bash
sudo systemctl is-active moo-graph-api.service
sudo systemctl list-timers --all moo-graph-refresh.timer
sudo systemctl show moo-graph-refresh.service -p Result -p ExecMainStatus -p ExecMainExitTimestamp -p MemoryPeak
sudo journalctl -u moo-graph-refresh.service -u moo-graph-api.service --since today --no-pager
sudo stat -c '%y %n' /home/moo/toaststunt/db/world.db.new /var/lib/moo-graph/current.sqlite
df -h /var/lib/moo-graph
```

For alerts, run an authenticated status check from your monitoring host and check the last refresh result on the graph host. Use a threshold longer than the MOO checkpoint interval plus the timer interval and the longest expected build. For example, after defining `graph_request` above, the following Bash check exits unsuccessfully if the API is unavailable, the checkpoint is over two hours old or parse errors are present.

```bash
set -o pipefail
graph_request status | jq -e '
  .snapshot | .parse_errors == 0 and
  (.checkpoint_mtime | sub("[.][0-9]+Z$"; "Z") | fromdateiso8601) >= (now - 7200)
'
```

| Symptom | Action |
| --- | --- |
| API repeatedly exits at startup | Check the key and run `sqlite status` as the service account. Check the absolute Node path. After fixing the cause run `sudo systemctl reset-failed moo-graph-api.service` and `sudo systemctl start moo-graph-api.service`. |
| Refresh says `skipped` | Compare checkpoint modification times. No new checkpoint means no rebuild. |
| Refresh fails immediately | Check the journal, directory permissions and other writers using the same lock. A lock file can remain on disk when unlocked. |
| Old results despite a healthy API | Compare the input mtime with `snapshot.checkpoint_mtime`. Check timer state, extraction errors, available disk and memory. A failed refresh preserves the old snapshot. |
| Parser diagnostics | Save the reported verb ID, file, position and small source sample privately. Investigate parser coverage before retrying. Avoid posting private source in public logs. |
| Killed or timed-out build | Check `journalctl -k` for memory pressure and the refresh service journal for timeouts. Measure before changing limits. After a hard kill inspect private `.moo-refresh-*` and `.moo-graph-*` directories only after confirming there is no active writer. |

See [systemd.service](https://man7.org/linux/man-pages/man5/systemd.service.5.html), [systemd.timer](https://man7.org/linux/man-pages/man5/systemd.timer.5.html) and [systemd.exec](https://man7.org/linux/man-pages/man5/systemd.exec.5.html) for restart, calendar and filesystem options.

## Upgrade

Keep the state and key. Update the graph host first, then the MCP host. Stop the timer and let any active refresh finish before replacing dependencies. Use the same Node installation as the services. The checkout below tracks `main`. If you installed the testing branch, verify that `git status --short` is clean and run `git fetch origin main` followed by `git switch main` before updating. If you cloned only the testing branch, first add the branch with `git remote set-branches --add origin main` and fetch it. Keep local service customizations under `/etc/systemd/system/` so upgrades leave them intact.

```bash
sudo systemctl stop moo-graph-refresh.timer
sudo systemctl status moo-graph-refresh.service --no-pager
```

Once the refresh has finished, run the following as the checkout owner. Restart the API only after the build succeeds. If you changed installed units, run `sudo systemctl daemon-reload` first.

```bash
cd /home/moo/moo-code-graph
git pull --ff-only && npm ci && npm run build &&
  sudo systemctl restart moo-graph-api.service &&
  sudo systemctl start moo-graph-refresh.timer
```

Recheck API status, timer and client tools. A failed upgrade can leave the timer stopped. Restore the previous working build and start the timer again if needed. All eight queries use SQLite schema 1. When upgrading from v0.1.0, run `sudo systemctl start moo-graph-refresh.service` or wait for the timer. The new indexer rebuilds the current checkpoint once. Check `code_graph_status` for `impact` and `path` in `operations` and true values for `capabilities.pass_calls` and `capabilities.ordered_dispatch` before relying on the new edges. A newer server can read the old snapshot during the rebuild.

For a manual rebuild outside scheduled work, verify the input is current first. `--force` also permits rollback to an older checkpoint.

```bash
cd /home/moo/moo-code-graph
sudo -u moo /usr/bin/flock -n /var/lib/moo-graph/refresh.lock \
  /usr/bin/node --max-old-space-size=256 dist/cli.js sqlite refresh \
  /home/moo/toaststunt/db/world.db.new --out /var/lib/moo-graph/current.sqlite --force
```

### Rotate the key

Generate a new file with `keygen --out /var/lib/moo-graph/graph.next.key` as the graph user. Distribute private copies under temporary names to each authorized client. Schedule a short interruption because there is only one active key. Replace the old files by renaming within their respective directories, restart the API and MCP processes, and repeat the authenticated status check. Retire the old copies after verification.
