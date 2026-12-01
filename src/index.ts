import { createApp } from "./app.ts";
import { EnvironmentError, loadEnv } from "./config/env.ts";
import { initializeFirebase } from "./config/firebase.ts";
import { startNotificationWorker } from "./services/notificationWorker.ts";
import { startSupersededCheckoutWorker } from "./services/payment.service.ts";

try {
  const { host, port, projectId, expoAccessToken, locationPolicy, corsAllowedOrigins } = loadEnv();
  const { auth, firestore } = initializeFirebase(projectId);
  const server = createApp(auth, firestore, locationPolicy, corsAllowedOrigins).listen(port, host);

  server.once("listening", () => {
    server.once("close", startNotificationWorker(firestore, expoAccessToken));
    server.once("close", startSupersededCheckoutWorker(firestore));
    const address = host.includes(":") ? `[${host}]` : host;
    console.log(`LabCheckIn API listening on http://${address}:${port}`);
  });
  server.once("error", () => {
    console.error("Unable to listen on the configured HOST and PORT.");
    process.exitCode = 1;
  });
} catch (error) {
  const message = error instanceof EnvironmentError ? error.message : "Unable to initialize the API.";
  console.error(message);
  process.exitCode = 1;
}
