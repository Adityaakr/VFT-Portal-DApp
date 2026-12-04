import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Server } from 'http';
import { AppModule } from './app.module';
import {
  allowedOrigins,
  ConfigError,
  describeProxyTrust,
  requireOrigin,
  trustProxyHops,
  turnstileSecret,
  uploadBodyTimeoutMs,
} from './config';

// Time limits: headers, then an idle socket (it also covers the wait for Pinata, including its
// short 429 retries). The body has UPLOAD_BODY_TIMEOUT_MS, enforced per upload by the gate
// interceptor; the server's own request timeout (checked only every 30 s by Node) is a backstop.
const HEADERS_TIMEOUT_MS = 15_000;
const SOCKET_TIMEOUT_MS = 120_000;

async function bootstrap() {
  // Importing AppModule has already loaded .env, so this sees the same values as the app.
  // Number of reverse proxies in front of this service; 0 means req.ip is the socket address and
  // a client-supplied X-Forwarded-For is ignored. Mandatory in production.
  const hops = trustProxyHops(process.env);
  // Only the Tokenator frontends may upload from a browser (CORS here, the Origin check in the
  // upload guard); both values are validated before anything starts.
  const allowed = allowedOrigins(process.env);
  requireOrigin(process.env);
  // Production refuses to start without Turnstile unless that is opted out explicitly.
  const turnstile = turnstileSecret(process.env) !== undefined;
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', hops);
  const logger = new Logger('Bootstrap');
  logger.log(describeProxyTrust(hops));
  if (!turnstile) {
    logger.warn(
      'Turnstile is off (TURNSTILE_SECRET is empty): uploads are limited per IP only',
    );
  }
  app.enableCors({ origin: allowed });
  const server: Server = await app.listen(Number(process.env.PORT ?? 3000));
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = uploadBodyTimeoutMs(process.env) + HEADERS_TIMEOUT_MS;
  server.setTimeout(SOCKET_TIMEOUT_MS);
}
bootstrap().catch((error) => {
  // Message only: never dump an error object that may hold configuration.
  console.error(
    error instanceof ConfigError
      ? `configuration error: ${error.message}`
      : `failed to start: ${error?.message}`,
  );
  process.exit(1);
});
