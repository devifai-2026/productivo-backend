import { Router } from 'express';
import { authenticate, requireProductOwner } from '../middleware/auth.js';
import { getOverview, getLogs, getPayments, deletePayments, getUsers, getAllUsers, getRevenue, getFunnel, getPhoneRequests, getHeatmap, getSignupFunnel, getVisitor, blockSuperadmin, deleteSuperadminAccount } from '../controllers/superAdminController.js';

const router = Router();

router.use(authenticate, requireProductOwner);

router.get('/users', getUsers);
router.get('/all-users', getAllUsers);
router.get('/revenue', getRevenue);
router.get('/funnel', getFunnel);
router.get('/phone-requests', getPhoneRequests);
router.get('/heatmap', getHeatmap);
router.get('/signup-funnel', getSignupFunnel);
router.get('/visitor/:anonId', getVisitor);
router.get('/overview', getOverview);
router.get('/logs', getLogs);
router.get('/payments', getPayments);
router.delete('/payments', deletePayments);

router.patch('/accounts/:id/block', blockSuperadmin);
router.delete('/accounts/:id', deleteSuperadminAccount);

export default router;
