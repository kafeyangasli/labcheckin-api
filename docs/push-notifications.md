# Leave decisions, session alerts, and Expo push notifications

Use the same API origin as attendance, with HTTPS in production. The routes below use the `/api` prefix. Send `Content-Type: application/json` with a JSON body. Registration, legacy deletion, and leave review use `Authorization: Bearer <Firebase ID token>`. The API verifies expiry and revocation and uses the verified UID. Detachment uses the installation secret described below. [Firebase ID tokens](https://firebase.google.com/docs/auth/admin/verify-id-tokens) · [Session revocation](https://firebase.google.com/docs/auth/admin/manage-sessions)

## API contract

| Method and path | JSON body | Success |
| --- | --- | --- |
| `POST /api/device-tokens` | `{"installationId":"<stable ID>","expoPushToken":"ExponentPushToken[...]","detachKey":"<optional secret>"}` | `204`, empty body |
| `DELETE /api/device-tokens` | `{"installationId":"<stable ID>"}`. Applies to legacy registrations without a detach key. | `204`, empty body, including on a repeat request |
| `POST /api/device-tokens/detach` | `{"installationId":"<stable ID>","detachKey":"<secret>"}`. Works after Firebase sign-out. | `204`, including for a stale or already-used key |
| `POST /api/leave/:leaveId/approve` | Empty body, `{}`, or `{"reviewNote":"<optional note>"}`. Explicit `null` is accepted. | `200` |
| `POST /api/leave/:leaveId/reject` | `{"reviewNote":"<required reason>"}` | `200` |

Generate an installation ID from at least 128 bits of randomness and persist it per installation across accounts. The API accepts 16–128 URL-safe letters, digits, underscores, and hyphens. Generate `detachKey` from 32 cryptographically random bytes encoded as unpadded base64url. Store it securely before registering and generate a fresh one for each new sign-in attachment, including a new sign-in by the same account. Keep the same key when renewing that attachment or rotating the push token. The server stores a hash and grants a seven-day lease to these registrations. Renew while signed in before the lease expires. The worker skips expired registrations.

Pause registration before signing out and wait for any in-flight registration. If detachment cannot reach Express, persist the installation ID and old detach key for retry once online, then proceed with local sign-out. Retry with the original key after Firebase sign-out and remove it after `204`. No previous account credentials are needed. A new registration supersedes the old one, and a stale retry cannot detach the new key. The worker may already have handed a push to Expo before it learns of sign-out. Keep the Expo token and detach key out of logs. Older clients can continue to use bearer-authenticated deletion for their legacy registration.

Generate the route parameter from both IDs on the review record. Firestore keys the participation by student UID within each session. The API path uses a composite of the two IDs so reviews for the same student in different sessions address different records.

```ts
const leaveId = encodeURIComponent(JSON.stringify([record.sessionId, record.studentId]));
const rejectPath = `/api/leave/${leaveId}/reject`;
const rejectionBody = JSON.stringify({ reviewNote });
```

The API trims `reviewNote`. A rejection requires 5–500 characters after trimming, measured in JavaScript string length to match the existing Expo validation. Approval allows up to 500 characters after trimming. Both routes accept only the documented body fields.

```json
{
  "ok": true,
  "data": {
    "sessionId": "session-id",
    "studentId": "student-uid",
    "status": "rejected",
    "reviewedBy": "assistant-uid",
    "reviewNote": "Reason shown on the student's leave detail.",
    "notification": { "status": "queued", "jobId": "<sha256>" }
  }
}
```

The response confirms the decision and the job committed atomically. Read the authoritative `reviewedAt` from the existing Firestore listener. If a request loses its response and a retry returns `409 CONFLICT`, refresh the record to see the committed decision. [Firestore transactions](https://firebase.google.com/docs/firestore/manage-data/transactions)

```json
{"ok":false,"error":{"code":"CONFLICT","message":"The leave request is no longer pending."}}
```

| HTTP | Codes and conditions |
| --- | --- |
| `400` | `VALIDATION_ERROR`, `INVALID_REQUEST`, or `INVALID_JSON` for invalid input |
| `401` | `UNAUTHENTICATED` for a missing or rejected Firebase token |
| `403` | `FORBIDDEN` when the caller cannot review the class's leave request |
| `404` | `NOT_FOUND` for a missing leave, session, class, or class membership |
| `409` | `CONFLICT` for an already-reviewed leave or `DEVICE_LIMIT_REACHED` at ten devices per account |
| `413`, `415` | Body over 16 KiB or unsupported content type or encoding |
| `429` | `RATE_LIMITED`. Use the `Retry-After` header |
| `500`, `503` | `INTERNAL_ERROR` or `SERVICE_UNAVAILABLE` |

Notification routes have a per-process limit of 120 requests per minute per IP seen by Express. Registration and legacy deletion also share a per-process limit of 20 requests per minute per authenticated UID. The documented Nginx configuration forwards its resolved client IP to Express. [Nginx setup](deployment.md#4-configure-nginx-and-https)

## Firestore data and delivery tracking

- `sessions/{sessionId}/participations/{studentId}` remains the source of truth. The assistant currently assigned to the class can review inherited pending leave, including pending leave on a closed session. A decision records the actual reviewer in `reviewedBy`. The original assistant attribution stays on the historical record. The student's canonical membership must still match the student and class and may be inactive for historical leave.
- `deviceTokens/{tokenId}` stores `userId`, `installationId`, `expoPushToken`, `registrationId`, `createdAt`, and `updatedAt`, plus `detachKeyHash` and `expiresAt` for leased registrations. The ID is the SHA-256 of `JSON.stringify([uid, installationId])`. Registration atomically removes older registrations for the same installation or Expo token, including registrations under a different user. A transfer that hits the new account's ten-device limit still removes superseded registrations. Each successful registration gets a new `registrationId` so an old receipt cannot delete a refreshed registration.
- `deviceTokenLocks` stores timestamps under hashed scope keys to serialize concurrent registrations for the same user, installation, or token.
- `notificationJobs/{jobId}` stores the event type, recipient UID, session ID, opaque leave reference, timestamps, lease, and sanitized error code. Each delivery entry associates the device record ID and the registration version used for the send with its receipt IDs and attempt status. The worker reads the Expo token from the device record at send time. Review notes stay on the participation document.

Keep the default single-field indexes on `deviceTokens.userId`, `deviceTokens.installationId`, `deviceTokens.expoPushToken`, and `notificationJobs.nextAttemptAt` (ascending). These queries use one field each. The job document ID is a SHA-256 digest of the participation path. The push payload uses this opaque value for `data.leaveId` and includes both the lowercase `data.type` and the mobile app's uppercase `data.eventType`, plus `data.sessionId` and the job creation timestamp in milliseconds. The existing Expo tap handler routes to the student's leave detail using the session ID.

| State | Meaning |
| --- | --- |
| `queued`, `sending`, `retry_scheduled` | Work is pending, leased for a send, or scheduled to retry |
| `awaiting_receipts` | Expo accepted at least one ticket and its receipt is pending |
| `provider_accepted` | Expo reported acceptance by FCM or APNs for the applicable device deliveries |
| `partial_failure`, `failed` | Some or all attempted device deliveries failed or ran out of retries |
| `no_devices` | No current eligible registration was available to receive the push |

The Expo ticket, provider receipt, and device delivery are distinct stages. Exactly-once push delivery cannot be guaranteed. A process can lose an accepted ticket before recording it, and a push already in flight can reach a device after sign-out. The worker rereads current registrations before sending, persists accepted tickets before later receipt checks, and deletes an unregistered device only when its registration version still matches. [Expo push tickets and receipts](https://docs.expo.dev/push-notifications/sending-notifications/)

## Hosting

The worker runs in the existing long-lived Express process on the VPS. It polls Firestore every five seconds between batches, claims work with two-minute leases, and recovers abandoned claims. Expo request deadlines are shorter than the lease. Send retries use exponential backoff with up to five worker send attempts per device. Receipt checks start after 15 minutes and are bounded by 16 attempts and a 23-hour receipt window per ticket. A job has a cap of 40 worker claims. Future receipt checks wait in Firestore while the process is down. A deployment that suspends the process between requests needs an always-on worker process to make progress.

Use the existing Firebase project and Application Default Credentials for the API service identity. That identity needs Firebase Auth user lookup plus Firestore read/write access for the data above. Set `EXPO_ACCESS_TOKEN` in the server environment when enhanced push security is enabled in Expo. Register Expo tokens for the app's configured EAS project. [Firebase Admin setup](https://firebase.google.com/docs/admin/setup) · [Expo Node server SDK](https://github.com/expo/expo-server-sdk-node)

## Expo and Firestore Rules handoff

1. Replace direct token writes and token lookup with API registration and installation-specific deletion. Roll out fresh registrations for supported mobile clients.
2. Route approval and rejection through the API using the encoded ID and `reviewNote` contract above. Keep the Firestore read listeners for pending reviews and student leave detail. Remove client-side push dispatch for these decisions.
3. Remove the existing `allow update: if ownsParentClass() && validReview();` from the nested `/sessions/{sessionId}/participations/{studentId}` match and remove the unused `validReview` helper. Preserve the existing participation reads and creates and the collection group read rules. The decision and any server-side classification or attendance updates use privileged writers.
4. Add the following server-only matches inside `match /databases/{database}/documents` and audit overlapping wildcards for permissive rules. Firestore grants access when any matching rule permits it. [Firestore Rules structure](https://firebase.google.com/docs/firestore/security/rules-structure)

```javascript
match /deviceTokens/{tokenId} {
  allow read, write: if false;
}
match /deviceTokenLocks/{lockId} {
  allow read, write: if false;
}
match /notificationJobs/{jobId} {
  allow read, write: if false;
}
match /sessionNotificationEvents/{eventId} {
  allow read, write: if false;
}
match /roomBookingLocks/{lockId} {
  allow read, write: if false;
}
```

Ship the leave migration with the review-rule change so older clients cannot bypass the API and skip job creation.

## Session alert endpoints

Send `Authorization: Bearer <Firebase ID token>` and `Content-Type: application/json` to both routes. URL-encode the Firestore session document ID with `encodeURIComponent(sessionId)`. Both routes use the `/api/v1` JSON limit of 16 KiB and the shared 120 requests per IP per minute limit per process. The existing Firebase Admin middleware checks expiry and revocation and supplies the UID. [Firebase Admin setup](https://firebase.google.com/docs/admin/setup) · [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)

| Method and path | JSON body |
| --- | --- |
| `POST /api/v1/sessions/:sessionId/open` | `{}` |
| `PATCH /api/v1/sessions/:sessionId/schedule` | Object with at least one of `title`, `labId`, `timeZone`, `startsAt`, `endsAt`, or legacy `room`. Every supplied value is a string. |

Titles and rooms allow 1–200 characters after trimming. Time-zone labels allow 1–100 characters after trimming and are stored as supplied after trimming. Serialize `startsAt` and `endsAt` with `Date.toISOString()` in UTC with millisecond precision, for example `2026-12-01T02:00:00.000Z`. The time-zone label is session metadata. Firestore stores the schedule instants as `Timestamp` fields and the API applies no offset based on the label.

Both routes require an `assistant` profile and current assignment in `classes/{classId}.assistantId`. The class and session must be active. Opening requires `not_open` status and a Firestore read time at or after `startsAt`. It writes `status: open`, `openedAt`, and `updatedAt`. Editing also requires `not_open` status. A supplied start on a changed schedule cannot be in the past, and the effective end must follow the effective start. Send the selected `labId` and omit `room` when changing a linked room. Express validates the active laboratory and derives its label. Legacy sessions without a lab link can still submit `room`. Creation and editing share the room-overlap transaction. Sessions that meet at a boundary can share a room. [Scheduling API](api.md#post-apiv1sessions)

Both endpoints return `200` with the same shape. This example shows a successful opening with a lab link. An edit returns `status: "not_open"`. An effective no-op returns `changed: false` and `queuedJobs: 0`.

```json
{
  "ok": true,
  "data": {
    "sessionId": "session-id",
    "classId": "class-id",
    "status": "open",
    "changed": true,
    "title": "Praktikum Fisika",
    "room": "Lab A",
    "labId": "lab-id",
    "timeZone": "Asia/Jakarta",
    "startsAt": "2026-12-01T02:00:00.000Z",
    "endsAt": "2026-12-01T04:00:00.000Z",
    "notification": { "queuedJobs": 1 }
  }
}
```

`queuedJobs` counts durable session events committed by the request. A change queues one event. The worker determines the number of recipients asynchronously. The existing Firestore listener supplies the canonical `openedAt` and `updatedAt` values.

```json
{"ok":false,"error":{"code":"NOT_STARTED","message":"The session cannot be opened before its scheduled start."}}
```

| HTTP | Codes and conditions |
| --- | --- |
| `400` | `VALIDATION_ERROR` for invalid ID, body, or schedule. `INVALID_JSON` or `INVALID_REQUEST` for malformed JSON or requests. |
| `401` | `UNAUTHENTICATED` for a missing or rejected Firebase token. |
| `403` | `FORBIDDEN` for an ineligible role or mismatched ownership. |
| `404` | `NOT_FOUND` for a missing session or class. |
| `409` | `SESSION_ARCHIVED`, `CLASS_ARCHIVED`, `LAB_UNAVAILABLE`, `NOT_STARTED`, or `CONFLICT` for an ineligible status or overlapping room booking. |
| `413` | `PAYLOAD_TOO_LARGE` for JSON over 16 KiB. |
| `415` | `UNSUPPORTED_MEDIA_TYPE` or `UNSUPPORTED_ENCODING`. |
| `429` | `RATE_LIMITED`. Honor `Retry-After`. |
| `500`, `503` | `INTERNAL_ERROR` for unexpected server or Firestore failures. `SERVICE_UNAVAILABLE` when Firebase Auth verification is unavailable. |

### Session jobs and payloads

The session write commits atomically with one event in `sessionNotificationEvents`. The worker reads the commit-time snapshot in pages of 50. It selects active canonical memberships and profiles with both `role` and `requestedRole` set to `student`. It commits each page's deterministic recipient jobs and resume cursor together. Keep `sessionNotificationEvents.nextAttemptAt` indexed. An event whose snapshot is older than one hour is marked `failed` with `ROSTER_SNAPSHOT_EXPIRED`. Pages already committed remain available for delivery. [Firestore historical read limits](https://docs.cloud.google.com/firestore/docs/reference/rest/v1/TransactionOptions)

The worker resolves current, unexpired device registrations when it starts sending. It continues to track Expo tickets and provider receipts independently. A student without a usable registration can finish as `no_devices`. [Expo push tickets and receipts](https://docs.expo.dev/push-notifications/sending-notifications/)

| Job type | `data.eventType` | Title | Body |
| --- | --- | --- | --- |
| `session_opened` | `SESSION_OPENED` | Sesi Praktikum Dibuka | `Sesi "<title>" di ruang <room> telah dibuka. Silakan lakukan presensi.` |
| `schedule_changed` | `SCHEDULE_CHANGED` | Perubahan Jadwal Praktikum | `Jadwal sesi "<title>" telah diperbarui.` |

Both payloads carry `data.sessionId`, `data.classId`, `data.timestamp` in Unix milliseconds, and `data.recipientKey`. Compute the key as lowercase SHA-256 hex of the UTF-8 bytes of `JSON.stringify([eventType, sessionId, timestamp, recipientUid])`. Expo can recompute it using the restored signed-in student's UID before routing a cold-start tap. Treat payloads without the key as ineligible for cold-start recovery. The key is a routing check for the intended account. Destination authorization still depends on Firebase.

### Mobile cutover and rules

1. Use `POST /api/v1/sessions/availability` for a non-reserving availability check and `POST /api/v1/sessions` for the final booking. Pass the selected `labId` on creation and on room changes. Keep subscriptions for state and server timestamps. [Scheduling API](api.md#post-apiv1sessions)
2. In `src/lib/labCheckInApi.ts`, allow `PATCH` and read the API error envelope for these calls so the UI can distinguish `NOT_STARTED`, `CLASS_ARCHIVED`, `SESSION_ARCHIVED`, and `CONFLICT`. Use the existing `EXPO_PUBLIC_LABCHECKIN_API_URL`, current user's `getIdToken()`, and one retry on `401` with `getIdToken(true)` if the same user is still signed in. On a timeout or other ambiguous response, reconcile with the session listener before retrying. An intervening edit can make an old patch a new change. Use the existing token registration and tap handler. For Expo Web on another origin, include `POST`, `PATCH`, and the two request headers in the matching CORS preflight policy. [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
3. Coordinate the client cutover with Firestore Rules. Once the supported clients book through Express, disable direct session creation and narrow session reads to authorized classes. Keep direct close and archive checks aligned with current assignment if those operations remain in Firestore. [Firestore Rules structure](https://firebase.google.com/docs/firestore/security/rules-structure)
