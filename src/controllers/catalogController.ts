import { Request, Response, RequestHandler } from 'express';
import { xmlEscape } from '../util';
import {
  beginCxmlPunchout,
  beginOciLogin,
  CatalogRequestError,
  completeCxmlCart,
  completeOciCart,
  renderCxmlCatalog,
  renderOciCatalog
} from '../services/catalogService';

function formBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)
    ? req.body as Record<string, unknown>
    : {};
}

function handleError(res: Response, error: unknown, cxml = false): void {
  if (error instanceof CatalogRequestError) {
    if (cxml) {
      const code = error.status;
      const text = code === 403 ? 'Forbidden' : code === 409 ? 'Conflict' : code === 404 ? 'Not Found' : 'Bad Request';
      res.status(code).type('text/xml').send(
        `<?xml version="1.0" encoding="UTF-8"?><cXML payloadID="${Date.now()}@supplier-mock" timestamp="${new Date().toISOString()}">` +
        `<Response><Status code="${code}" text="${text}">${xmlEscape(error.message)}</Status></Response></cXML>`
      );
    } else {
      res.status(error.status).type('text/plain').send(`${error.message}\n`);
    }
    return;
  }
  console.error('Catalog request failed:', error);
  res.status(500).type('text/plain').send('Internal server error\n');
}

function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
}

export const receivePunchoutSetup: RequestHandler = async (req, res) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const response = await beginCxmlPunchout(raw);
    noStore(res);
    res.type('text/xml').send(response);
  } catch (error) {
    handleError(res, error, true);
  }
};

export const showCxmlCatalog: RequestHandler = async (req, res) => {
  try {
    const html = await renderCxmlCatalog(req.params.token);
    noStore(res);
    res.type('html').send(html);
  } catch (error) {
    handleError(res, error);
  }
};

export const returnCxmlCart: RequestHandler = async (req, res) => {
  try {
    const html = await completeCxmlCart(req.params.token, formBody(req));
    noStore(res);
    res.type('html').send(html);
  } catch (error) {
    handleError(res, error);
  }
};

export const receiveOciLogin: RequestHandler = async (req, res) => {
  try {
    const { catalogHtml } = await beginOciLogin(formBody(req));
    noStore(res);
    res.type('html').send(catalogHtml);
  } catch (error) {
    handleError(res, error);
  }
};

export const showOciCatalog: RequestHandler = async (req, res) => {
  try {
    const html = await renderOciCatalog(req.params.token);
    noStore(res);
    res.type('html').send(html);
  } catch (error) {
    handleError(res, error);
  }
};

export const returnOciCart: RequestHandler = async (req, res) => {
  try {
    const html = await completeOciCart(req.params.token, formBody(req));
    noStore(res);
    res.type('html').send(html);
  } catch (error) {
    handleError(res, error);
  }
};
