import { Router } from 'express';
import { requireDashboardToken } from '../middleware/adminToken.js';
import { copyCustomers, customerStatus } from '../services/customer-copy.js';

/** The CUSTOMERS tab. Counts only: nobody's name or address leaves through here. */
const router = Router();
router.use(requireDashboardToken);

const fail = (res, message) => (err) => {
    console.error('customers:', err.message);
    res.status(500).json({ error: message });
};

router.get('/', (_req, res) => customerStatus().then((s) => res.json(s)).catch(fail(res, 'Something went wrong')));
router.post('/copy', (_req, res) => copyCustomers().then((r) => res.status(r.error ? 400 : 200).json(r))
    .catch(fail(res, 'The copy did not finish. Nothing is lost: press it again to carry on.')));

export default router;
