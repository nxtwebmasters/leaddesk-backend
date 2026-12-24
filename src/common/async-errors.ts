import type { NextFunction, Request, Response } from 'express';

// ai_generated_code: Express 4 ignores rejected promises from async handlers, which leaves the request hanging and can
// stop the process. This passes them to the global error handler. Import it before any router is created.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Layer = require('express/lib/router/layer');

Layer.prototype.handle_request = function handleRequest(req: Request, res: Response, next: NextFunction): void {
  const handler = this.handle;
  if (handler.length > 3) {
    next();
    return;
  }
  try {
    const result = handler(req, res, next);
    if (result && typeof result.catch === 'function') {
      result.catch((err: unknown) => next(err || new Error('Request handler failed')));
    }
  } catch (err) {
    next(err);
  }
};
