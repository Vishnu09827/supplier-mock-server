import express, { Router } from 'express';
import { receiveAs2Message } from '../controllers/as2Controller';
import {
  receiveOciLogin,
  receivePunchoutSetup,
  returnCxmlCart,
  returnOciCart,
  showCxmlCatalog,
  showOciCatalog
} from '../controllers/catalogController';
import { rawBody, receivePurchaseOrder } from '../controllers/inboundController';

const router = Router();
router.post('/po', rawBody(), receivePurchaseOrder(null));
router.post('/cxml', rawBody(), receivePurchaseOrder('cxml'));
router.post('/cxml/punchout', rawBody('1mb'), receivePunchoutSetup);
router.get('/punchout/catalog/:token', showCxmlCatalog);
router.post('/punchout/cart/:token', express.urlencoded({ extended: false, limit: '64kb' }), returnCxmlCart);
router.post('/oci/login', express.urlencoded({ extended: false, limit: '64kb' }), receiveOciLogin);
router.get('/oci/catalog/:token', showOciCatalog);
router.post('/oci/cart/:token', express.urlencoded({ extended: false, limit: '64kb' }), returnOciCart);
router.post('/edi/x12', rawBody(), receivePurchaseOrder('x12'));
router.post('/edi/edifact', rawBody(), receivePurchaseOrder('edifact'));
router.post('/as2', rawBody(), receiveAs2Message);

export default router;
