import express, { NextFunction, Request, Response, Router } from 'express';
import config from '../config';
import {
  createPartner,
  createCatalogItem,
  createScenario,
  deleteCatalogItem,
  deletePartner,
  deleteScenario,
  getPurchaseOrder,
  listMessages,
  listOutbound,
  listPartners,
  listCatalogItems,
  listPurchaseOrders,
  listScenarioNames,
  listScenarios,
  resendOutbound,
  resendPurchaseOrder,
  updatePartner,
  updateCatalogItem
} from '../controllers/adminController';

const router: Router = express.Router();
router.use(express.json({ limit: '1mb' }));
router.use((req: Request, res: Response, next: NextFunction) => {
  if (!config.adminToken) return next();
  const token = (req.headers.authorization || '').replace(/^Bearer /i, '') || String(req.headers['x-admin-token'] || '');
  return token === config.adminToken ? next() : res.status(401).json({ error: 'unauthorized' });
});

router.get('/scenarios/list', listScenarioNames);
router.get('/partners', listPartners);
router.post('/partners', createPartner);
router.put('/partners/:id', updatePartner);
router.delete('/partners/:id', deletePartner);
router.get('/catalog', listCatalogItems);
router.post('/catalog', createCatalogItem);
router.put('/catalog/:id', updateCatalogItem);
router.delete('/catalog/:id', deleteCatalogItem);
router.get('/scenarios', listScenarios);
router.post('/scenarios', createScenario);
router.delete('/scenarios/:id', deleteScenario);
router.get('/messages', listMessages);
router.get('/pos', listPurchaseOrders);
router.get('/pos/:id', getPurchaseOrder);
router.post('/pos/:id/resend', resendPurchaseOrder);
router.get('/outbound', listOutbound);
router.post('/outbound/:id/resend', resendOutbound);

export default router;
