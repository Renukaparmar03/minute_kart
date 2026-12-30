import { connectDB, disconnectDB } from './src/config/db.js';
import { validateConfig } from './src/config/validateEnv.js';
import { logger } from './src/utils/logger.js';
import { expireExpiredOffers } from './src/modules/food/admin/services/admin.service.js';
import { activateDueScheduledOrders } from './src/modules/food/orders/services/order.service.js';
import { syncExpiredFssaiNotifications } from './src/modules/food/restaurant/services/fssaiExpiry.service.js';
import { initMilkPlanCron } from './src/modules/dudhwala/jobs/milkPlan.job.js';

let expireOffersInterval = null;
let fssaiExpiryInterval = null;
let scheduledOrdersInterval = null;

const gracefulShutdown = async (signal) => {
    logger.info(`${signal} received, starting graceful shutdown of Scheduler server`);
    try {
        if (expireOffersInterval) clearInterval(expireOffersInterval);
        if (fssaiExpiryInterval) clearInterval(fssaiExpiryInterval);
        if (scheduledOrdersInterval) clearInterval(scheduledOrdersInterval);
        await disconnectDB();
        logger.info('Graceful shutdown of Scheduler server complete');
        process.exit(0);
    } catch (err) {
        logger.error(`Shutdown error: ${err.message}`);
        process.exit(1);
    }
};

const startSchedulerServer = async () => {
    try {
        validateConfig();
        
        // Connect to Database
        await connectDB();
        
        logger.info('Scheduler Server started successfully');

        // 1. Expire Offers Scheduler
        const runExpire = async () => {
            try {
                logger.info('Running expireExpiredOffers job...');
                await expireExpiredOffers();
            } catch (err) {
                logger.error(`Expire offers error: ${err.message}`);
            }
        };
        runExpire();
        expireOffersInterval = setInterval(runExpire, 5 * 60 * 1000);

        // 2. FSSAI Expiry Sync Scheduler
        const runFssaiExpirySync = async () => {
            try {
                logger.info('Running syncExpiredFssaiNotifications job...');
                await syncExpiredFssaiNotifications();
            } catch (err) {
                logger.error(`FSSAI expiry sync error: ${err.message}`);
            }
        };
        runFssaiExpirySync();
        fssaiExpiryInterval = setInterval(runFssaiExpirySync, 60 * 60 * 1000);

        // 3. Milk Subscription Automation
        initMilkPlanCron();

        // 4. Send scheduled orders to the restaurant 15 minutes before their slot (also works without the queue)
        const runScheduledOrders = async () => {
            try {
                await activateDueScheduledOrders();
            } catch (err) {
                logger.error(`Scheduled orders error: ${err.message}`);
            }
        };
        runScheduledOrders();
        scheduledOrdersInterval = setInterval(runScheduledOrders, 60 * 1000);

        process.on('SIGINT', () => gracefulShutdown('SIGINT'));
        process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
        process.on('SIGUSR2', () => gracefulShutdown('SIGUSR2'));

        process.on('unhandledRejection', (err) => {
            logger.error(`Unhandled Rejection in Scheduler Server: ${err?.message || err}`);
        });

        process.on('uncaughtException', (err) => {
            logger.error(`Uncaught Exception in Scheduler Server: ${err?.message || err}`);
            process.exit(1);
        });

    } catch (error) {
        logger.error(`Error starting scheduler server: ${error.message}`);
        process.exit(1);
    }
};

startSchedulerServer();
