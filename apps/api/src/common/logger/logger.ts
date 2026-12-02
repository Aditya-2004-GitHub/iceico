import pino, { type DestinationStream } from 'pino';

export function createLogger(level: string, service = 'api', destination?: DestinationStream) {
  const options: pino.LoggerOptions = {
    level,
    base: { service },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.body',
        'password',
        'token',
        'accessToken',
        'refreshToken',
        'secret',
        'access_token',
        'client_secret',
        'appSecret',
        'verifyToken',
        'to',
        'recipient',
        '*.password',
        '*.token',
        '*.accessToken',
        '*.refreshToken',
        '*.secret',
        '*.access_token',
        '*.client_secret',
        '*.appSecret',
        '*.to',
        '*.recipient',
      ],
      remove: true,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  return destination ? pino(options, destination) : pino(options);
}

export type AppLogger = ReturnType<typeof createLogger>;
