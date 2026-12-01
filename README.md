# LabCheckIn API

Standalone Express and TypeScript API for LabCheckIn. The foundation initializes Firebase Authentication and Cloud Firestore through the Firebase Admin SDK and exposes a process health check and a protected identity endpoint.

## Local setup

1. Use Node.js 24 LTS (24.12 or newer) or Node.js 26 LTS with npm.
2. Run `npm install` from the repository root to install dependencies and generate `package-lock.json`.
3. Copy `.env.example` to `.env`. The example uses the shared LabCheckIn Firebase project, `labcheckin-58c73`.
4. Configure Application Default Credentials (ADC) with an identity authorized for that project. To use a team-provided service-account JSON file, keep it outside the repository and set `GOOGLE_APPLICATION_CREDENTIALS` to its absolute path in `.env` or in the shell. The protected identity endpoint uses the Firebase Auth user lookup permission (`firebaseauth.users.get`) for revocation and account status checks.
5. Run `npm run dev` and use `http://127.0.0.1:3000`.

`npm run dev` runs the TypeScript entry point in Node.js watch mode. To run compiled JavaScript, use `npm run build` followed by `npm start`. Shell variables override values from `.env`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | Use `production` on the server. It requires a loopback bind and rejects Firebase emulator settings. |
| `HOST` | `127.0.0.1` | Bind address. Set it explicitly to a LAN IP for local device development if needed. |
| `PORT` | `3000` | TCP port from 1 to 65535. |
| `FIREBASE_PROJECT_ID` | Required | Firebase project used to validate token audience and initialize Firestore. |
| `GOOGLE_APPLICATION_CREDENTIALS` | ADC discovery | Optional absolute path to a server credential file. |
| `CORS_ALLOWED_ORIGINS` | Empty | Comma-separated browser origins for Expo Web. [CORS setup](docs/deployment.md#cors) |

## Routes

See the [Indonesian API documentation](docs/api.md) for request, response, and Expo examples.

| Method and path | Authentication | Response |
| --- | --- | --- |
| `GET /health` | Public | `200` with `{"status":"ok"}`. Reports process liveness only. |
| `GET /api/v1/auth/me` | `Authorization: Bearer <firebase-id-token>` | `200` with `{"ok":true,"data":{"uid":"<verified-uid>"}}`. |
| `POST /api/v1/attendance/qr/issue` | Firebase Bearer token for the assistant assigned to the class | Send `{"sessionId":"<session-id>"}` as JSON. A `200` response contains `sessionId`, `qrPayload`, and `expiresAt`. |
| `POST /api/v1/attendance/check-in` | Firebase Bearer token for the student | Checks QR, student eligibility, and location. Records attendance using the session's snapshot of the class's grace period and fine amount. |

Errors return `{"ok":false,"error":{"code":"<code>","message":"<message>"}}`. Authentication failures return `401 UNAUTHENTICATED`; unexpected Firebase Auth verification failures return `503 SERVICE_UNAVAILABLE`.

Versioned routes accept JSON bodies up to 16 KiB and are limited to 120 requests per client IP per minute per process. Express trusts up to two proxy hops. Use HTTPS at the reverse proxy and configure it to forward a trusted client IP. [Nginx setup](docs/deployment.md#4-configure-nginx-and-https)

QR issuance requires an open session and an active session and class. Requests return the session's active QR payload and its original expiry while it is valid. If the active record is missing, expired, or contains only a legacy digest, issuance generates a QR that expires 15 minutes after the Firestore transaction reads the active record. The active token is stored in the server-only Firestore document. Keep the token and the `qrPayload` response out of logs.

## Check-in validation status

Check-in validates the QR, student eligibility, and location in the attendance write transaction. The geofence uses the active laboratory referenced by `sessions.labId`. Location readings with `capturedAt` must meet the configured age, clock skew, and accuracy limits. Require the timestamp after all supported clients send it. [Check-in contract](docs/api.md#post-apiv1attendancecheck-in)

## Regression tests

Run `node --test` for the CORS checks. To include the detachment race test, start a local Firestore emulator and set `FIRESTORE_EMULATOR_HOST` to its loopback address and port.

## Deployment

Use the [Ubuntu VPS deployment guide](docs/deployment.md) for Docker, Firebase credentials, Nginx, HTTPS, and CORS behavior.
