import express from 'express';
import cors from 'cors';
import healthRoutes from './routes/health.routes.js';
import authRoutes from './routes/auth.routes.js';
import orderRoutes from './routes/order.routes.js';
import paymentRoutes from './routes/payment.routes.js';
import reviewRoutes from './routes/review.routes.js';
import catalogRoutes from './routes/catalog.routes.js';
import adminRoutes from './routes/admin.routes.js';
import { MANAGED_UPLOAD_ROOT } from './config/uploads.js';
import { errorHandler } from './middlewares/errorHandler.js';

const app = express();

const trustProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS || '0', 10);
if (Number.isInteger(trustProxyHops) && trustProxyHops > 0) {
  app.set('trust proxy', trustProxyHops);
}

app.use(cors());
app.use(express.json());
app.use('/api/uploads', express.static(MANAGED_UPLOAD_ROOT, {
  dotfiles: 'deny',
  index: false,
  maxAge: '1d',
  setHeaders(res, filePath) {
    if (filePath.toLowerCase().endsWith('.avif')) {
      res.setHeader('Content-Type', 'image/avif');
    }
  },
}));

// API routes
app.use('/api', healthRoutes);
app.use('/api', authRoutes);
app.use('/api', orderRoutes);
app.use('/api', paymentRoutes);
app.use('/api', reviewRoutes);
app.use('/api', catalogRoutes);
app.use('/api', adminRoutes);

// Catch-all 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: `Route not found: ${req.method} ${req.originalUrl}`
    }
  });
});

// Centralized error handler
app.use(errorHandler);

export default app;
