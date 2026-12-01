# Deploy LabCheckIn API on Ubuntu

This guide uses Docker Engine and Nginx on the same Ubuntu VPS. The container shares the host network and the API binds to `127.0.0.1:3000`. Nginx handles public HTTPS on port 443. Run the commands manually and replace `api.example.com` and `deploy` with your DNS name and SSH user.

The API serves scheduling, QR and attendance, device registration, leave decisions, and Midtrans Sandbox payments. Run the Express process continuously so it can expand session alerts, process push receipts, and reconcile superseded checkouts. Before rolling out check-in, link existing in-use sessions to their verified laboratory IDs. [API contract](api.md) · [Notification hosting](push-notifications.md#hosting)

## 1. Prepare the VPS and DNS

1. Install Docker Engine with the Buildx and Compose plugins on Ubuntu. This guide assumes the standard rootful Docker daemon without user namespace remapping. [Docker installation guide](https://docs.docker.com/engine/install/ubuntu/)
2. Install and enable Nginx and the Docker service.

   ```bash
   sudo apt update
   sudo apt install nginx
   sudo systemctl enable --now docker nginx
   ```

3. Point an `A` record for `api.example.com` to the VPS public IPv4 address. Add an `AAAA` record only if the VPS and Nginx are reachable over IPv6. If you use an `AAAA` record, uncomment the IPv6 listener in the Nginx configuration below.
4. Allow inbound TCP 80 and 443 in the VPS provider firewall and any Ubuntu firewall. Preserve access on your actual SSH port before enabling or changing the firewall. Keep TCP 3000 private. [Ubuntu firewall guide](https://ubuntu.com/server/docs/how-to/security/firewalls/)

The Dockerfile supplies Node.js 24 LTS, installs the lockfile dependencies, compiles TypeScript, then prunes development dependencies. The VPS runs the compiled JavaScript as the image's unprivileged `node` user.

## 2. Upload the source and configure Firebase

From the local API repository, transfer the build inputs to a fresh release directory on the server.

```bash
ssh deploy@api.example.com "mkdir -p ~/labcheckin-release-1"
scp -r Dockerfile .dockerignore compose.yaml package.json package-lock.json tsconfig.json src deploy@api.example.com:labcheckin-release-1/
```

Use an authorized service account for `labcheckin-58c73` with permission to look up Firebase Auth users and to read and write the Firestore data used by the API and notification worker. Transfer the key over SSH to a private directory outside the release directory. On the VPS, install it under a root-only directory. Change `/secure/upload/serviceAccountKey.json` to the path of the transferred key. UID and GID 1000 match the Docker image's `node` user.

```bash
sudo install -d -o root -g root -m 0700 /opt/labcheckin-api
sudo install -o 1000 -g 1000 -m 0400 /secure/upload/serviceAccountKey.json /opt/labcheckin-api/serviceAccountKey.json
sudoedit /opt/labcheckin-api/.env
```

Set the following contents in `/opt/labcheckin-api/.env`. The credential path refers to the file inside the container. [Firebase Admin SDK setup](https://firebase.google.com/docs/admin/setup)

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
FIREBASE_PROJECT_ID=labcheckin-58c73
GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/firebase.json
```

Keep the key outside the build context and mount it read-only at runtime. Remove the extra uploaded copy once the installed key has been verified. [Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/)

## 3. Build and start the container

### Docker Compose

The Compose service keeps the API on `127.0.0.1:3000` for host Nginx and uses the credential and environment files from step 2. If you previously started the API with `docker run`, stop that container before starting Compose so port 3000 is available. Run from the release directory. [Docker host networking](https://docs.docker.com/engine/network/drivers/host/) · [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/)

```bash
cd ~/labcheckin-release-1
sudo docker compose config --quiet
sudo env LABCHECKIN_IMAGE_TAG=release-1 docker compose up --build --wait --wait-timeout 120
sudo docker compose logs --tail 100 api
curl -fsS http://127.0.0.1:3000/health
```

For an update, upload the new release to a fresh directory and repeat the command with a new image tag. Retain the previous image for rollback. To roll back to `release-1`, run the following from the directory containing that release's Compose file. [Compose startup and wait options](https://docs.docker.com/reference/cli/docker/compose/up/)

```bash
sudo env LABCHECKIN_IMAGE_TAG=release-1 docker compose up --no-build --pull never --wait --wait-timeout 120
```

### Docker CLI

On the VPS, use a distinct image tag for each release.

```bash
cd ~/labcheckin-release-1
image=labcheckin-api:release-1
sudo docker build --pull -t "$image" .
```

Run the container with the selected image tag. Host networking lets Nginx on the VPS reach the container's loopback listener. [Docker host networking](https://docs.docker.com/engine/network/drivers/host/)

```bash
sudo docker run -d --name labcheckin-api \
  --network host --restart unless-stopped --init --log-driver local \
  --env-file /opt/labcheckin-api/.env \
  --mount type=bind,source=/opt/labcheckin-api/serviceAccountKey.json,target=/run/secrets/firebase.json,readonly \
  "$image"

sudo docker ps --filter name=labcheckin-api
curl -fsS http://127.0.0.1:3000/health
```

Expect `{"status":"ok"}`. This confirms the process is reachable. Use a valid Firebase ID token from the configured project on `GET /api/v1/auth/me` over HTTPS to verify authentication after setting up Nginx.

## 4. Configure Nginx and HTTPS

Save this server block in `/etc/nginx/sites-available/labcheckin-api` with your actual domain.

```nginx
server {
    listen 80;
    # listen [::]:80;
    server_name api.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host "";
        proxy_set_header Forwarded "";
    }
}
```

Enable the site and verify plain HTTP reachability before requesting a certificate.

```bash
sudo ln -s /etc/nginx/sites-available/labcheckin-api /etc/nginx/sites-enabled/labcheckin-api
sudo nginx -t && sudo systemctl reload nginx
curl -fsS http://api.example.com/health
```

For a fresh installation, follow the Certbot snap prerequisites and run the commands below. If you already manage Certbot through another installation method, use your existing Certbot executable for certificate issuance and renewal. [Certbot instructions for Nginx](https://certbot.eff.org/instructions?ws=nginx&os=snap)

```bash
sudo snap install --classic certbot
sudo /snap/bin/certbot --nginx --redirect -d api.example.com
sudo /snap/bin/certbot renew --dry-run
curl -fsS https://api.example.com/health
```

Express trusts up to two proxy hops. Keep the Express listener private and have Nginx overwrite incoming `X-Forwarded-For` with its resolved client IP so rate limits use a trusted address. If another proxy fronts Nginx, configure Nginx to resolve client addresses from that trusted upstream. [Express behind proxies](https://expressjs.com/en/guide/behind-proxies/) · [Nginx proxy headers](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header)

## 5. Logs, updates, and rollback for Docker CLI containers

Express writes one JSON log line per request to stdout with the HTTP method, matched route template, response status, elapsed time, and outcome. The route is null when processing ends before a route matches. A client disconnect is logged as `aborted`, with a null status if the response headers were never sent. The log uses route templates so leave IDs, query strings, headers, and bodies stay out of request logs.

With Compose, stream API request logs and worker errors with `sudo docker compose logs -f api`. With Docker CLI, use `sudo docker logs -f labcheckin-api`.

```bash
sudo docker ps -a --filter name=labcheckin-api
sudo docker logs --tail 100 labcheckin-api
sudo journalctl -u docker -u nginx --since "1 hour ago"
sudo tail -n 100 /var/log/nginx/error.log
```

Restart the current release with `sudo docker restart labcheckin-api`. Docker manages restart on boot through the container's `unless-stopped` policy. [Docker restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/)

To update, transfer the new release into a fresh directory and build it with a new image tag. Keep the running container in place until the new image builds. Then stop and rename the current container using its release identifier.

```bash
sudo docker stop labcheckin-api
sudo docker rename labcheckin-api labcheckin-api-release-1
```

Set `image` to the new tag and repeat the container run command from step 3. Check health over loopback and HTTPS. This replacement has a short interruption because both releases use the same port.

To roll back, remove the failed replacement container if it was created and restore the saved container name. Use the actual name of the saved release.

```bash
if sudo docker container inspect labcheckin-api >/dev/null 2>&1; then
  sudo docker stop labcheckin-api
  sudo docker rm labcheckin-api
fi
sudo docker rename labcheckin-api-release-1 labcheckin-api &&
  sudo docker start labcheckin-api
curl -fsS https://api.example.com/health
```

## CORS

For Expo Web on a separate origin, set `CORS_ALLOWED_ORIGINS` in `/opt/labcheckin-api/.env` and recreate the running container with the new environment. Use comma-separated HTTP or HTTPS origins with no trailing slash or path. For example, set `CORS_ALLOWED_ORIGINS=http://localhost:8081,https://web.example.com` if both origins serve your app. Leave it unset when every client is native or shares the API origin.

Express handles `OPTIONS` preflight under `/api` for allowlisted origins. It allows `Authorization` and `Content-Type` and exposes the response `Date` header so Expo Web can calculate QR expiry using server time. Keep the Nginx proxy passing these requests and headers through to Express. Firebase bearer authorization still applies to the API routes. [Express CORS reference](https://expressjs.com/en/resources/middleware/cors/)
