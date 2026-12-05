import { assertPaymentsDatabaseSafe, loadPaymentsEnv } from './helpers/assertPaymentsDb.js';

loadPaymentsEnv();
assertPaymentsDatabaseSafe(process.env);
