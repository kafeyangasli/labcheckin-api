import { createHash } from "node:crypto";
import { Expo, type ExpoPushErrorReceipt, type ExpoPushMessage } from "expo-server-sdk";
import { Agent } from "undici";
import type { NotificationJob } from "./notificationJobs.ts";

type PushFailure = { status: "error"; code: string; retryable: boolean; scope: "item" | "request" };
export type TicketResult = { status: "accepted"; receiptId: string } | PushFailure;
export type ReceiptResult = { status: "provider_accepted" } | { status: "missing" } | PushFailure;
export type PushTarget = { id: string; expoPushToken: string };

const knownErrors = new Set([
  "DeveloperError", "DeviceNotRegistered", "ExpoError", "InvalidCredentials",
  "MessageRateExceeded", "MessageTooBig", "MismatchSenderId", "ProviderError",
]);

function itemFailure(error: ExpoPushErrorReceipt): PushFailure {
  const code = error.details?.error ?? "EXPO_ITEM_ERROR";
  return {
    status: "error",
    scope: "item",
    code: knownErrors.has(code) ? code : "EXPO_ITEM_ERROR",
    retryable: code === "MessageRateExceeded" || code === "ExpoError",
  };
}

function requestFailure(error: unknown): PushFailure {
  const status = error && typeof error === "object" && "statusCode" in error
    ? error.statusCode : undefined;
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600) {
    return {
      status: "error",
      scope: "request",
      code: `EXPO_HTTP_${status}`,
      retryable: status === 408 || status === 429 || status >= 500,
    };
  }
  return { status: "error", scope: "request", code: "EXPO_REQUEST_FAILED", retryable: true };
}

const malformedResponse: PushFailure = {
  status: "error",
  scope: "request",
  code: "EXPO_INVALID_RESPONSE",
  retryable: true,
};

function pushContent(job: NotificationJob): Pick<ExpoPushMessage, "title" | "body" | "data" | "priority"> {
  const timestamp = job.createdAt.toMillis();
  if (job.type === "session_opened" || job.type === "schedule_changed") {
    const opened = job.type === "session_opened";
    const eventType = opened ? "SESSION_OPENED" : "SCHEDULE_CHANGED";
    const recipientKey = createHash("sha256")
      .update(JSON.stringify([eventType, job.sessionId, timestamp, job.recipientUid])).digest("hex");
    return {
      title: opened ? "Sesi Praktikum Dibuka" : "Perubahan Jadwal Praktikum",
      body: job.type === "session_opened"
        ? `Sesi "${job.sessionTitle}" di ruang ${job.sessionRoom} telah dibuka. Silakan lakukan presensi.`
        : `Jadwal sesi "${job.sessionTitle}" telah diperbarui.`,
      priority: "high",
      data: {
        eventType,
        sessionId: job.sessionId,
        classId: job.classId,
        timestamp,
        recipientKey,
      },
    };
  }

  if ("fineId" in job) {
    const messages = {
      fine_created: {
        eventType: "FINE_CREATED",
        title: "Tagihan Denda Baru",
        body: "Denda keterlambatan tersedia di daftar tagihan Anda.",
      },
      payment_succeeded: {
        eventType: "PAYMENT_SUCCEEDED",
        title: "Pembayaran Berhasil",
        body: "Pembayaran denda Anda berhasil.",
      },
      payment_failed: {
        eventType: "PAYMENT_FAILED",
        title: "Pembayaran Gagal",
        body: "Percobaan pembayaran denda Anda gagal atau kedaluwarsa.",
      },
    };
    const { title, body, eventType } = messages[job.type];
    return {
      title,
      body,
      data: {
        type: job.type,
        eventType,
        fineId: job.fineId,
        sessionId: job.sessionId,
        timestamp,
        ...(job.type === "fine_created" ? {} : { orderId: job.orderId }),
      },
    };
  }

  const approved = job.type === "leave_approved";
  return {
    title: approved ? "Leave Request Approved" : "Leave Request Rejected",
    body: approved ? "Your leave request has been approved." : "Your leave request has been rejected.",
    data: {
      type: job.type,
      eventType: approved ? "LEAVE_APPROVED" : "LEAVE_REJECTED",
      leaveId: job.leaveId,
      sessionId: job.sessionId,
      timestamp,
    },
  };
}

export function createExpoPushService(accessToken?: string) {
  async function withDeadline<T>(request: (expo: Expo) => Promise<T>): Promise<T> {
    // Each operation owns its dispatcher so an expired request cannot continue under a lost lease.
    const agent = new Agent({ connectTimeout: 5_000 });
    const deadline = setTimeout(() => {
      void agent.destroy(new Error("Expo request exceeded its deadline.")).catch(() => {});
    }, 25_000);
    try {
      return await request(new Expo({ accessToken, httpAgent: agent, retryMinTimeout: 1_000 }));
    } finally {
      clearTimeout(deadline);
      void agent.destroy().catch(() => {});
    }
  }

  return {
    async send(job: NotificationJob, targets: PushTarget[]) {
      const content = pushContent(job);
      const messages: ExpoPushMessage[] = targets.map(({ expoPushToken }) => ({
        to: expoPushToken,
        sound: "default",
        channelId: "default",
        ...content,
      }));

      return withDeadline(async (expo) => {
        const results = new Map<string, TicketResult>();
        let offset = 0;
        for (const chunk of expo.chunkPushNotifications(messages)) {
          const batch = targets.slice(offset, offset + chunk.length);
          offset += chunk.length;
          try {
            const tickets = await expo.sendPushNotificationsAsync(chunk);
            batch.forEach((target, index) => {
              const ticket = tickets[index];
              if (ticket?.status === "ok" && typeof ticket.id === "string" && ticket.id.length > 0) {
                results.set(target.id, { status: "accepted", receiptId: ticket.id });
              } else {
                results.set(target.id, ticket?.status === "error" ? itemFailure(ticket) : malformedResponse);
              }
            });
          } catch (error) {
            const failure = requestFailure(error);
            for (const { id } of batch) results.set(id, failure);
          }
        }
        return results;
      });
    },

    async checkReceipts(receiptIds: string[]) {
      return withDeadline(async (expo) => {
        const results = new Map<string, ReceiptResult>();
        for (const chunk of expo.chunkPushNotificationReceiptIds(receiptIds)) {
          try {
            const receipts = await expo.getPushNotificationReceiptsAsync(chunk);
            for (const id of chunk) {
              const receipt = receipts[id];
              if (receipt?.status === "ok") {
                results.set(id, { status: "provider_accepted" });
              } else {
                results.set(id, receipt?.status === "error" ? itemFailure(receipt) : { status: "missing" });
              }
            }
          } catch (error) {
            const failure = requestFailure(error);
            for (const id of chunk) results.set(id, failure);
          }
        }
        return results;
      });
    },
  };
}
