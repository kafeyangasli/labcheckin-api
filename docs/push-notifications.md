# Leave decisions and Expo push notifications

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

The mobile session-opened and schedule-changed dispatchers also query device tokens today. Those events need their own trusted dispatch path before they can use the backend registry. The leave migration should ship with the review-rule change so older clients cannot bypass the API and skip job creation.
