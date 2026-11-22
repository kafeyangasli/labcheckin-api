# Leave decisions, session alerts, and Expo push notifications

Use the same API origin as attendance, with HTTPS in production. The four routes below use the `/api` prefix. Send `Authorization: Bearer <Firebase ID token>` on every request and `Content-Type: application/json` when sending a body. The API verifies expiry and revocation and uses the verified UID for all authorization. [Firebase ID tokens](https://firebase.google.com/docs/auth/admin/verify-id-tokens) · [Session revocation](https://firebase.google.com/docs/auth/admin/manage-sessions)

## API contract

| Method and path | JSON body | Success |
| --- | --- | --- |
| `POST /api/device-tokens` | `{"installationId":"<stable ID>","expoPushToken":"ExponentPushToken[...]"}` | `204`, empty body |
| `DELETE /api/device-tokens` | `{"installationId":"<stable ID>"}` | `204`, empty body, including on a repeat request |
| `POST /api/leave/:leaveId/approve` | Empty body, `{}`, or `{"reviewNote":"<optional note>"}`. Explicit `null` is accepted. | `200` |
| `POST /api/leave/:leaveId/reject` | `{"reviewNote":"<required reason>"}` | `200` |

Generate an installation ID from at least 128 bits of randomness and persist it per installation across accounts. The API accepts 16–128 URL-safe letters, digits, underscores, and hyphens. Register after login and when the push token changes. Complete device deletion with the current account's ID token before signing out or switching accounts. Serialize registration and sign-out so a previous account's delayed registration cannot reclaim the installation. Keep the installation ID and push token private.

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

Notification routes share a per-process limit of 120 requests per minute per IP seen by Express. The device endpoints also share a per-process limit of 20 requests per minute per authenticated UID. The documented Nginx configuration forwards its resolved client IP to Express. [Nginx setup](deployment.md#4-configure-nginx-and-https)

## Firestore data and delivery tracking

- `sessions/{sessionId}/participations/{studentId}` remains the source of truth. Reviews require an `assistant` profile in `users/{uid}`, current ownership in `classes/{classId}.assistantId`, and matching assistant IDs on the session and participation. The student's `memberships/{classId}_{studentId}` record must match the student and class. A student membership can be inactive when a historical leave is reviewed. The decision uses the existing `status`, `reviewNote`, `reviewedBy`, `reviewedAt`, and `updatedAt` fields.
- `deviceTokens/{tokenId}` stores `userId`, `installationId`, `expoPushToken`, `registrationId`, `createdAt`, and `updatedAt`. The ID is the SHA-256 of `JSON.stringify([uid, installationId])`. Registration atomically removes older registrations for the same installation or Expo token, including registrations under a different user. A transfer that hits the new account's ten-device limit still removes superseded registrations. Each successful registration gets a new `registrationId` so an old receipt cannot delete a refreshed registration. Legacy documents using the mobile app's `uid` and `token` fields need fresh registration to acquire a stable installation ID.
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
```

Ship the leave migration with the review-rule change so older clients cannot bypass the API and skip job creation.

## Session alert endpoints

Send `Authorization: Bearer <Firebase ID token>` and `Content-Type: application/json` to both routes. URL-encode the Firestore session document ID with `encodeURIComponent(sessionId)`. Both routes use the `/api/v1` JSON limit of 16 KiB and the shared 120 requests per IP per minute limit per process. The existing Firebase Admin middleware checks expiry and revocation and supplies the UID. [Firebase Admin setup](https://firebase.google.com/docs/admin/setup) · [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)

| Method and path | JSON body |
| --- | --- |
| `POST /api/v1/sessions/:sessionId/open` | `{}` |
| `PATCH /api/v1/sessions/:sessionId/schedule` | Object with at least one of `title`, `room`, `timeZone`, `startsAt`, `endsAt`. Every supplied value is a string. |

Titles and rooms allow 1–200 characters after trimming. Time-zone labels allow 1–100 characters after trimming and are stored as supplied after trimming. Serialize `startsAt` and `endsAt` with `Date.toISOString()` in UTC with millisecond precision, for example `2026-12-01T02:00:00.000Z`. The time-zone label is session metadata. Firestore stores the schedule instants as `Timestamp` fields and the API applies no offset based on the label.

Both routes require the caller's `users/{uid}.role` to be `assistant`, matching `assistantId` on `sessions/{sessionId}` and `classes/{classId}`, with both documents active. Opening requires `not_open` status and a Firestore read time at or after `startsAt`. It writes `status: open`, `openedAt`, and `updatedAt`. Editing requires `not_open` status. The effective end must follow the effective start, and a supplied start on a changed schedule cannot be in the past. An effective edit checks for overlapping nonarchived sessions with the same room across all classes. Sessions that touch at a boundary can share a room.

Both endpoints return `200` with the same shape. This example shows a successful opening. An edit returns `status: "not_open"`, and an effective no-op returns `changed: false` and `queuedJobs: 0` without a Firestore write. A real edit or opening with no eligible students still returns `changed: true` and `queuedJobs: 0`.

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
    "timeZone": "Asia/Jakarta",
    "startsAt": "2026-12-01T02:00:00.000Z",
    "endsAt": "2026-12-01T04:00:00.000Z",
    "notification": { "queuedJobs": 2 }
  }
}
```

`queuedJobs` counts committed jobs for eligible students. The existing Firestore listener supplies the canonical `openedAt` and `updatedAt` values. Errors use the standard API envelope.

```json
{"ok":false,"error":{"code":"NOT_STARTED","message":"The session cannot be opened before its scheduled start."}}
```

| HTTP | Codes and conditions |
| --- | --- |
| `400` | `VALIDATION_ERROR` for invalid ID, body, or schedule. `INVALID_JSON` or `INVALID_REQUEST` for malformed JSON or requests. |
| `401` | `UNAUTHENTICATED` for a missing or rejected Firebase token. |
| `403` | `FORBIDDEN` for an ineligible role or mismatched ownership. |
| `404` | `NOT_FOUND` for a missing session or class. |
| `409` | `SESSION_ARCHIVED`, `CLASS_ARCHIVED`, `NOT_STARTED`, or `CONFLICT` for an ineligible session status or overlapping room booking. |
| `413` | `PAYLOAD_TOO_LARGE` for JSON over 16 KiB. |
| `415` | `UNSUPPORTED_MEDIA_TYPE` or `UNSUPPORTED_ENCODING`. |
| `429` | `RATE_LIMITED`. Honor `Retry-After`. |
| `500`, `503` | `INTERNAL_ERROR` for unexpected server or Firestore failures. `SERVICE_UNAVAILABLE` when Firebase Auth verification is unavailable. |

### Session jobs and payloads

The transaction reads the canonical `memberships/{classId}_{studentId}` records for the class. It requires active memberships with matching assistant IDs and `users/{studentId}` profiles with both `role` and `requestedRole` set to `student`. Session `participations` record attendance or leave. Active enrollment determines session alert eligibility. The transaction commits the session write and one `notificationJobs` document per eligible student together. Each job ID hashes the event, session path, source document version, and student UID. A later genuine edit gets a new version, and a repeated opening or unchanged effective patch creates no jobs. Transaction limits apply to the entire roster and fan-out. The session change and jobs all fail together if the transaction cannot commit. [Firestore transactions](https://firebase.google.com/docs/firestore/manage-data/transactions) · [Firestore transaction isolation](https://firebase.google.com/docs/firestore/transaction-data-contention)

The active roster is captured at commit time, consistent with storing a fixed recipient UID on each leave job. Enrollment or profile changes after commit apply to future events. The worker resolves device registrations for that UID when it starts sending and uses the existing registration checks, retries, ticket and receipt processing. A student without a usable registration can finish as `no_devices`. An Expo ticket or provider receipt represents acceptance at that stage. Device delivery can still fail. [Expo push tickets and receipts](https://docs.expo.dev/push-notifications/sending-notifications/) · [Expo Node server SDK](https://github.com/expo/expo-server-sdk-node)

| Job type | `data.eventType` | Title | Body |
| --- | --- | --- | --- |
| `session_opened` | `SESSION_OPENED` | Sesi Praktikum Dibuka | `Sesi "<title>" di ruang <room> telah dibuka. Silakan lakukan presensi.` |
| `schedule_changed` | `SCHEDULE_CHANGED` | Perubahan Jadwal Praktikum | `Jadwal sesi "<title>" telah diperbarui.` |

Both payloads carry `data.sessionId`, `data.classId`, and `data.timestamp`, the numeric job creation time in Unix milliseconds. Jobs capture the session title for both events and the room for openings. The push uses the `default` Android channel, default sound, and high priority. The tap handler routes students to `/(student)/sessions/${sessionId}` using `eventType` and `sessionId`.

### Mobile cutover and rules

1. In `src/features/practicum/practicumService.ts`, replace `openSession`'s Firestore update transaction with the open POST and replace `updateSession`'s direct schedule write and edit-time conflict query with the schedule PATCH. Serialize only supported fields and serialize dates with `toISOString()`. The existing session edit form can retain its local hour and date checks. `createSession` still uses its own room check. Keep session subscriptions for state and server timestamps.
2. In `src/lib/labCheckInApi.ts`, allow `PATCH` and read the API error envelope for these calls so the UI can distinguish `NOT_STARTED`, `CLASS_ARCHIVED`, `SESSION_ARCHIVED`, and `CONFLICT`. Use the existing `EXPO_PUBLIC_LABCHECKIN_API_URL`, current user's `getIdToken()`, and one retry on `401` with `getIdToken(true)` if the same user is still signed in. On a timeout or other ambiguous response, reconcile with the session listener before retrying. An intervening edit can make an old patch a new change. Use the existing token registration and tap handler. For Expo Web on another origin, include `POST`, `PATCH`, and the two request headers in the matching CORS preflight policy. [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
3. Coordinate the client cutover with Firestore Rules. In `firestore.rules` under `match /sessions/{sessionId}`, remove the `not_open → open` and schedule metadata edit branches from `validSessionUpdate()`. Keep `allow update: if isSessionOwner() && validSessionUpdate()` with only the existing `open → closed` and `not_open → archived` branches, including their field allowlists and server-time checks. Keep the `not_open` creation rule, session reads, and participation rules. Check overlapping `allow` rules and keep device tokens and jobs server-only. The Admin SDK applies the API authorization independently of client Rules. [Firestore Rules structure](https://firebase.google.com/docs/firestore/security/rules-structure)

Room validation for edits runs inside the API transaction. The existing mobile create flow checks availability separately from its write. Concurrent creates therefore retain the existing room-booking race.
