import express, { Express, Request, Response, NextFunction } from 'express';
// Import type declarations for req.user
import './types';
import session from 'express-session';
import ConnectPgSimple from 'connect-pg-simple';
import passport from 'passport';
import { Strategy as LocalStrategy } from 'passport-local';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import multer from 'multer';
import path from 'path';
import * as XLSX from 'xlsx';
import { WebSocketServer, WebSocket } from 'ws';
import { Server, createServer } from 'http';
import Stripe from 'stripe';
import cors from 'cors';
import { emailService } from './emailService';
import { oneSignalService } from './onesignal-service';
import { storage as dataStorage } from './storage';
import { smsService } from './sms';
import { notificationService } from './notifications';
import { messagingService } from './messaging-service';
import { formatDistanceToNow } from 'date-fns';
import admin from 'firebase-admin';
import { 
  insertUserSchema, 
  insertJobSchema, 
  insertProposalSchema, 
  insertReviewSchema,
  insertPaymentDisputeSchema,
  paymentDisputes,
  insertJobCommentSchema,
  insertConversationSchema,
  insertMessageSchema,
  insertNotificationSchema,
  insertStripeAccountSchema,
  insertJobShareSchema,
  insertJobReferralResponseSchema,
  insertDisputeAdminCommentSchema,
  insertDisputeStatusHistorySchema,
  disputeAdminComments,
  disputeStatusHistory,
  User,
  users,
  jobs,
  proposals,
  conversations,
  messages,
  notifications,
  stripeAccounts,
  reviews,
  jobComments,
  jobShares,
  jobReferralResponses,
  pushSubscriptions
} from '../shared/schema';
import { db } from './db';
import { handleErrorResponse, generateRequestId, AppError, SecurityErrors, type RequestContext } from './utils/error-handler';
import { DataSanitizer } from './utils/sanitizer';
import { HealthMonitor } from './utils/health-check';
import { jobPostLimiter } from './utils/rate-limiter';
import { BackupSystem } from './utils/backup-system';
import { LoadTester } from './utils/load-testing';
import { EnvironmentSecurity } from './utils/environment-security';
import { DatabaseSecurity } from './utils/database-security';
import { eq, sql, or, and, desc, asc, ne, isNull, isNotNull } from 'drizzle-orm';
import { ZodError } from 'zod';
import { fromZodError } from 'zod-validation-error';
// Removed Clerk authentication middleware

// Track WebSocket connections by user ID (Clerk user ID as string)
const connectedUsers = new Map<string, WebSocket>();

// Real-time notification broadcasting system
export const broadcastNotification = async (targetUserId: string, notification: any) => {
  try {
    console.log(`🔔 Broadcasting notification to user ${targetUserId}:`, {
      type: notification.type,
      title: notification.title,
      message: notification.message?.substring(0, 50) + '...'
    });
    
    // Store notification in database using dataStorage
    await dataStorage.createUnifiedNotification({
      id: `${notification.type}_${notification.proposalId || notification.jobId}_${notification.userId}_${Date.now()}`,
      ...notification,
      read: false,
      pushSent: false,
      deleted: false,
      createdAt: new Date()
    });
    
    // Send via WebSocket if user is connected
    const userSocket = connectedUsers.get(targetUserId);
    if (userSocket && userSocket.readyState === WebSocket.OPEN) {
      const wsMessage = {
        type: 'notification',
        notification: notification
      };
      userSocket.send(JSON.stringify(wsMessage));
      console.log(`📡 Real-time notification sent to user ${targetUserId}:`, notification.type);
    } else {
      console.log(`📡 User ${targetUserId} not connected for real-time notification:`, notification.type);
      console.log(`📊 Total connected users: ${connectedUsers.size}`);
      console.log(`📊 Connected user IDs: [${Array.from(connectedUsers.keys()).join(', ')}]`);
    }

    // Send push notification for Android/mobile users
    try {
      const { pushNotificationServer } = await import('./push-notifications');
      
      const pushSent = await pushNotificationServer.sendToUser(targetUserId, {
        title: notification.title,
        body: notification.message,
        type: notification.type,
        tag: `${notification.type}-${notification.jobId || notification.proposalId || Date.now()}`,
        data: {
          actionUrl: notification.actionUrl,
          jobId: notification.jobId,
          proposalId: notification.proposalId,
          type: notification.type,
          userId: targetUserId
        }
      });

      if (pushSent) {
        console.log(`📱 Push notification sent to user ${targetUserId}: ${notification.title}`);
        // Update notification in database to mark push as sent
        await dataStorage.updateNotificationPushStatus(notification.id, true);
      }
    } catch (pushError) {
      console.log(`⚠️ Push notification failed for user ${targetUserId}:`, pushError.message);
    }
  } catch (error) {
    console.error('❌ Error broadcasting notification:', error);
  }
};

// Broadcast to all connected users (for new job posts)
// Enhanced notification sending with SMS integration
const sendMultiChannelNotification = async (userId: number, notification: any) => {
  try {
    // Get user's notification preferences
    const userPrefs = await dataStorage.getUserNotificationPreferences(userId);
    const user = await dataStorage.getUser(userId);
    
    if (!user) {
      console.log(`User ${userId} not found for notification`);
      return;
    }

    // Send SMS if enabled and user has phone number
    if (userPrefs?.smsEnabled && user.phone) {
      try {
        switch (notification.type) {
          case 'new_job_posted':
            const metadata = JSON.parse(notification.metadata || '{}');
            await smsService.sendJobNotification(
              user.phone,
              notification.jobTitle,
              notification.amount,
              metadata.location || 'Location TBD'
            );
            break;
          case 'new_message':
            await smsService.sendMessageNotification(
              user.phone,
              notification.senderName,
              notification.messagePreview || ''
            );
            break;
          case 'proposal_received':
            await smsService.sendProposalNotification(
              user.phone,
              notification.jobTitle,
              'received'
            );
            break;
        }
        console.log(`📱 SMS sent to user ${userId} at ${user.phone}`);
      } catch (error) {
        console.error(`📱 SMS failed for user ${userId}:`, error);
      }
    }

    console.log(`🔔 Multi-channel notification processed for user ${userId} (SMS: ${userPrefs?.smsEnabled ? 'enabled' : 'disabled'})`);
  } catch (error) {
    console.error(`Error sending multi-channel notification to user ${userId}:`, error);
  }
};

const broadcastToAllUsers = async (notification: any, excludeUserId?: number) => {
  try {
    // Get all active users from database
    const allUsers = await db.select({ id: users.id }).from(users);
    console.log(`📋 Broadcasting to ${allUsers.length} users (excluding poster ID: ${excludeUserId})`);
    
    let notificationCount = 0;
    for (const user of allUsers) {
      if (excludeUserId && user.id === excludeUserId) continue;
      
      const userNotification = {
        ...notification,
        userId: user.id,
        id: `${notification.type}_${notification.jobId || 'general'}_${user.id}_${Date.now()}`
      };
      
      console.log(`🔔 Sending notification to user ${user.id}:`, userNotification.title);
      await broadcastNotification(user.id, userNotification);
      notificationCount++;
      
      // Send multi-channel notifications (SMS + Email) for major events
      // DISABLED: Preventing duplicate SMS notifications - SMS is now handled via unified notification system
      // if (notification.type === 'new_job_posted') {
      //   await sendMultiChannelNotification(user.id, userNotification);
      // }
    }
    console.log(`✅ Broadcast completed - sent ${notificationCount} notifications`);
  } catch (error) {
    console.error('❌ Error broadcasting to all users:', error);
  }
};

// Notification helper functions for different events
const NotificationHelpers = {
  // When poster posts a new job - notify all taskers
  newJobPosted: async (job: any, posterId: number) => {
    await broadcastToAllUsers({
      type: 'new_job_posted',
      title: 'New Job Available',
      message: `New ${job.category} job posted: "${job.title}"`,
      jobId: job.id,
      jobTitle: job.title,
      amount: job.budget,
      metadata: JSON.stringify({
        category: job.category,
        location: job.location
      }),
      actionUrl: `/job/${job.id}`
    }, posterId);
  },

  // When tasker submits proposal - notify poster
  proposalSubmitted: async (proposal: any, job: any, taskerName: string) => {
    await broadcastNotification(job.posterId, {
      id: `proposal_${proposal.id}_${job.posterId}_${Date.now()}`,
      type: 'proposal_received',
      userId: job.posterId,
      title: 'New Proposal Received',
      message: `${taskerName} submitted a proposal for "${job.title}"`,
      jobId: job.id,
      jobTitle: job.title,
      proposalId: proposal.id,
      taskerName: taskerName,
      amount: proposal.proposedPrice,
      actionUrl: `/job/${job.id}#proposals`
    });
  },

  // When poster accepts/rejects proposal - notify tasker
  proposalStatusChanged: async (proposal: any, job: any, status: 'accepted' | 'rejected') => {
    await broadcastNotification(proposal.userId, {
      id: `proposal_${status}_${proposal.id}_${proposal.userId}_${Date.now()}`,
      type: `proposal_${status}`,
      userId: proposal.userId,
      title: status === 'accepted' ? 'Proposal Accepted!' : 'Proposal Update',
      message: status === 'accepted' 
        ? `Your proposal for "${job.title}" has been accepted!`
        : `Your proposal for "${job.title}" was not selected`,
      jobId: job.id,
      jobTitle: job.title,
      proposalId: proposal.id,
      amount: proposal.proposedPrice,
      actionUrl: `/job/${job.id}`
    });
  },

  // When tasker marks job complete - notify poster
  jobCompleted: async (job: any, taskerName: string) => {
    await broadcastNotification(job.posterId, {
      id: `job_completed_${job.id}_${job.posterId}_${Date.now()}`,
      type: 'job_completed_by_tasker',
      userId: job.posterId,
      title: 'Job Completed',
      message: `${taskerName} has marked "${job.title}" as completed`,
      jobId: job.id,
      jobTitle: job.title,
      taskerName: taskerName,
      actionUrl: `/job/${job.id}`
    });
  },

  // When poster releases payment - notify tasker
  paymentReleased: async (job: any, proposal: any, amount: string) => {
    await broadcastNotification(proposal.userId, {
      id: `payment_released_${job.id}_${proposal.userId}_${Date.now()}`,
      type: 'payment_released',
      userId: proposal.userId,
      title: 'Payment Released',
      message: `Payment of $${amount} has been released for "${job.title}"`,
      jobId: job.id,
      jobTitle: job.title,
      amount: amount,
      paymentType: 'released',
      actionUrl: `/job/${job.id}`
    });
  },

  // When dispute is raised - notify both parties
  disputeRaised: async (job: any, dispute: any, raisedByUserId: number, otherPartyId: number) => {
    const disputeMsg = `A dispute has been raised for "${job.title}"`;
    
    await broadcastNotification(otherPartyId, {
      id: `dispute_raised_${dispute.id}_${otherPartyId}_${Date.now()}`,
      type: 'dispute_raised',
      userId: otherPartyId,
      title: 'Dispute Raised',
      message: disputeMsg,
      jobId: job.id,
      jobTitle: job.title,
      actionUrl: `/job/${job.id}`
    });
  },

  // When message is sent - notify recipient
  messageSent: async (conversation: any, message: any, senderName: string, recipientId: number) => {
    await broadcastNotification(recipientId, {
      id: `message_${message.id}_${recipientId}_${Date.now()}`,
      type: 'message_received',
      userId: recipientId,
      title: 'New Message',
      message: `${senderName}: ${message.content.substring(0, 50)}${message.content.length > 50 ? '...' : ''}`,
      senderId: message.senderId,
      senderName: senderName,
      messagePreview: message.content.substring(0, 100),
      jobId: conversation.jobId,
      actionUrl: `/messages?job=${conversation.jobId}`
    });
  },

  // When comment is posted - notify relevant parties
  commentPosted: async (job: any, comment: any, commenterName: string, targetUserId: number) => {
    await broadcastNotification(targetUserId, {
      id: `comment_${comment.id}_${targetUserId}_${Date.now()}`,
      type: 'comment_posted',
      userId: targetUserId,
      title: 'New Comment',
      message: `${commenterName} commented on "${job.title}": ${comment.content.substring(0, 50)}...`,
      jobId: job.id,
      jobTitle: job.title,
      actionUrl: `/job/${job.id}#comments`
    });
  }
};

// Authentication middleware with emergency session bypass
const isAuthenticated = async (req: any, res: any, next: any) => {
  console.log('🔐 Auth check:', {
    isAuthenticated: req.isAuthenticated(),
    hasUser: !!req.user,
    sessionID: req.sessionID,
    userId: req.user?.id,
    sessionExists: !!req.session,
    passportData: req.session?.passport
  });
  
  // Primary authentication check
  if (req.isAuthenticated() && req.user) {
    return next();
  }
  
  // Emergency session bypass - manually deserialize if passport failed
  if (req.session?.passport?.user && !req.user) {
    try {
      console.log('🔧 [EMERGENCY] Bypassing broken passport, manually deserializing user:', req.session.passport.user);
      const userId = req.session.passport.user;
      const user = await dataStorage.getUser(userId);
      
      if (user) {
        console.log('✅ [EMERGENCY] Manual user deserialization successful:', { id: user.id, email: user.email });
        req.user = user;
        return next();
      } else {
        console.log('❌ [EMERGENCY] User not found for manual deserialization:', userId);
      }
    } catch (error) {
      console.error('❌ [EMERGENCY] Manual deserialization failed:', error);
    }
  }
  
  console.log('❌ Authentication failed');
  res.status(401).json({ error: 'Authentication required' });
};

// Super Admin middleware
const requireSuperAdmin = (req: any, res: any, next: any) => {
  console.log('🔑 Super Admin check:', {
    isAuthenticated: req.isAuthenticated(),
    hasUser: !!req.user,
    userType: req.user?.userType,
    user_type: req.user?.user_type,
    fullUser: req.user
  });
  
  if (req.isAuthenticated() && req.user && (req.user.userType === 'superadmin' || req.user.user_type === 'superadmin')) {
    return next();
  }
  res.status(403).json({ error: 'Super admin access required' });
};

// Admin middleware (admin or superadmin)
const requireAdmin = (req: any, res: any, next: any) => {
  const userType = req.user?.userType || req.user?.user_type;
  if (req.isAuthenticated() && req.user && (userType === 'admin' || userType === 'superadmin')) {
    return next();
  }
  res.status(403).json({ error: 'Admin access required' });
};



// Initialize Stripe with Connect support
if (!process.env.STRIPE_SECRET_KEY) {
  throw new Error('STRIPE_SECRET_KEY environment variable is required');
}

if (!process.env.STRIPE_CONNECT_CLIENT_ID) {
  throw new Error('STRIPE_CONNECT_CLIENT_ID environment variable is required');
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2024-06-20',
});

// Stripe Connect configuration
const STRIPE_CONNECT_CLIENT_ID = process.env.STRIPE_CONNECT_CLIENT_ID;
// Legacy constant - now using tier-based commission rates via TierService
// const PLATFORM_FEE_PERCENTAGE = 0.05; // 5% platform fee (deprecated)

// Multer configuration for file uploads
const fileStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/');
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ 
  storage: fileStorage,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

// Enhanced session configuration with production security
const configureSession = (app: Express) => {
  const PgSessionStore = ConnectPgSimple(session);
  const isProduction = process.env.NODE_ENV === 'production';
  
  app.use(session({
    store: new PgSessionStore({
      conString: process.env.DATABASE_URL,
      tableName: 'sessions',
      createTableIfMissing: true, // Ensure table exists in all environments
      pruneSessionInterval: 60, // Clean expired sessions every 60 seconds
      maxAge: 14 * 24 * 60 * 60 * 1000, // 14 days session lifetime
    }),
    secret: process.env.SESSION_SECRET || (() => { throw new Error('SESSION_SECRET environment variable is required for security'); })(),
    resave: false,
    saveUninitialized: false,
    rolling: true, // Reset expiry on activity for security
    cookie: {
      secure: isProduction, // true in production, false in dev
      httpOnly: true,
      maxAge: 14 * 24 * 60 * 60 * 1000, // 14 days
      sameSite: isProduction ? 'none' : 'lax', // 'none' for cross-site Firebase→Backend session bridge in production
      path: '/', // Explicit path for security
      // No domain setting for local development compatibility
    },
    name: process.env.SESSION_COOKIE_NAME || 'mijobs.sid' // Custom name for security through obscurity
  }));
};

// Passport configuration
const configurePassport = (app: Express) => {
  app.use(passport.initialize());
  app.use(passport.session());

  passport.use(new LocalStrategy(
    { usernameField: 'email' },
    async (email, password, done) => {
      try {
        const user = await dataStorage.getUserByEmail(email);
        if (!user) {
          return done(null, false, { message: 'User not found' });
        }

        const isValidPassword = await bcrypt.compare(password, user.password);
        if (!isValidPassword) {
          return done(null, false, { message: 'Invalid password' });
        }

        return done(null, user);
      } catch (error) {
        return done(error);
      }
    }
  ));

  passport.serializeUser((user: any, done) => {
    console.log('🔍 [SERIALIZE] Serializing user:', { id: user.id, email: user.email });
    done(null, user.id);
  });

  passport.deserializeUser(async (id: any, done) => {
    try {
      // Handle both string and number IDs from session storage
      const userId = typeof id === 'string' ? parseInt(id, 10) : id;
      console.log('🔍 [DESERIALIZE] Attempting to deserialize user ID:', { original: id, parsed: userId, type: typeof id });
      
      if (isNaN(userId)) {
        console.log('❌ [DESERIALIZE] Invalid user ID format:', id);
        return done(null, false);
      }
      
      const user: User | null = await dataStorage.getUser(userId);
      if (!user) {
        console.log('❌ [DESERIALIZE] User not found for ID:', userId);
        // User no longer exists, clear the session
        return done(null, false);
      }
      
      // Temporarily disable 30-day inactivity check for development/testing
      // const lastLoginDiff = user.lastLoginAt ? Date.now() - user.lastLoginAt.getTime() : 0;
      // if (lastLoginDiff > 30 * 24 * 60 * 60 * 1000) { // 30 days inactive
      //   console.log('⚠️ [DESERIALIZE] User inactive for 30+ days, session cleared for security');
      //   return done(null, false);
      // }
      
      console.log('✅ [DESERIALIZE] User found and validated:', { id: user.id, email: user.email });
      done(null, user);
    } catch (error) {
      // Handle database errors gracefully
      console.error('❌ [DESERIALIZE] User deserialization error:', error);
      done(null, false);
    }
  });
};





// Broadcast function for WebSocket notifications (using connectedUsers map)
function broadcastToUser(userId: number, data: any) {
  const ws = connectedUsers.get(userId);
  if (ws && ws.readyState === WebSocket.OPEN) {
    console.log(`📡 Broadcasting to user ${userId}:`, data.type);
    ws.send(JSON.stringify(data));
  } else {
    console.log(`📡 User ${userId} not connected for broadcast:`, data.type);
  }
}

// Enhanced function to broadcast real-time badge updates
function broadcastBadgeUpdate(userId: number, count: number, triggerNotification: boolean = false, data: any = {}) {
  const ws = connectedUsers.get(userId);
  if (ws && ws.readyState === WebSocket.OPEN) {
    const badgeData = {
      type: 'badge_update',
      userId: userId,
      count: count,
      triggerNotification: triggerNotification,
      message: data.message || null,
      conversationId: data.conversationId || null,
      timestamp: new Date().toISOString()
    };
    
    console.log(`🔴 Broadcasting badge update to user ${userId}: count=${count}, notify=${triggerNotification}`);
    ws.send(JSON.stringify(badgeData));
  } else {
    console.log(`🔴 User ${userId} not connected for badge update`);
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Configure CORS to allow credentials FIRST
  const allowedOrigins = [
    process.env.FRONTEND_ORIGIN,
    'http://localhost:3000',
    'http://localhost:5000',
    'https://localhost:3000',
    'https://localhost:5000'
  ].filter(Boolean); // Remove undefined/null values

  app.use(cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) return callback(null, true);
      
      // Development: Allow localhost and 127.0.0.1 on common ports
      const isDev = process.env.NODE_ENV === 'development';
      if (isDev && (
        origin.includes('localhost') || 
        origin.includes('127.0.0.1') ||
        origin.includes('.replit.dev')
      )) {
        return callback(null, true);
      }
      
      // Production: Strict origin checking
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      
      console.log('🚫 CORS blocked origin:', origin);
      callback(new Error('Not allowed by CORS'), false);
    },
    credentials: true, // Essential for cookies/sessions
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    exposedHeaders: ['Set-Cookie'],
  }));

  console.log('✅ CORS configured with credentials support');
  
  // Configure session middleware SECOND
  configureSession(app);
  
  // Configure passport authentication SECOND
  configurePassport(app);
  
  // Register Stripe webhook endpoint THIRD, before other middleware that processes body
  app.post('/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig = req.headers['stripe-signature'] as string;
    
    let event;
    
    try {
      // Verify webhook signature for security
      if (process.env.STRIPE_WEBHOOK_SECRET && sig) {
        event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
        console.log('🔐 Verified Stripe webhook with signature');
      } else {
        // Fallback for development without signature
        console.log('⚠️  Processing webhook without signature verification');
        
        try {
          if (Buffer.isBuffer(req.body)) {
            event = JSON.parse(req.body.toString());
          } else if (typeof req.body === 'string') {
            event = JSON.parse(req.body);
          } else {
            event = req.body;
          }
        } catch (parseError) {
          console.error('❌ Webhook JSON parse error:', parseError);
          return res.status(400).send('Webhook Error: Invalid JSON format');
        }
      }
      
      console.log('📦 Webhook event processed:', event.type);
      
      console.log('🔔 Stripe webhook received:', event.type, 'at', new Date().toISOString());
      
      // Handle payment intent succeeded
      if (event.type === 'payment_intent.succeeded') {
        const paymentIntent = event.data.object;
        
        console.log('💳 Payment succeeded:', {
          id: paymentIntent.id,
          amount: paymentIntent.amount,
          currency: paymentIntent.currency,
          metadata: paymentIntent.metadata
        });
        
        // Update job status and send invoice
        if (paymentIntent.metadata.jobId) {
          const jobId = parseInt(paymentIntent.metadata.jobId);
          
          console.log('💳 Processing payment for job:', jobId, 'Amount:', paymentIntent.amount / 100);
          
          // Update job payment status
          await db.update(jobs)
            .set({
              paymentStatus: 'completed',
              status: 'paid',
              completedAt: new Date()
            })
            .where(eq(jobs.id, jobId));
          
          // Get job and poster details for invoice
          const [job] = await db.select({
            jobs: jobs,
            users: {
              email: users.email,
              firstName: users.firstName,
              lastName: users.lastName
            }
          })
            .from(jobs)
            .innerJoin(users, eq(jobs.userId, users.id))
            .where(eq(jobs.id, jobId))
            .limit(1);
          
          if (job && job.users.email) {
            try {
              console.log('📧 Generating invoice for payment:', paymentIntent.id, 'to:', job.users.email);
              await generateAndSendInvoice({
                jobId: jobId,
                jobTitle: job.jobs.title,
                amount: paymentIntent.amount / 100, // Convert from cents
                currency: paymentIntent.currency.toUpperCase(),
                paymentIntentId: paymentIntent.id,
                posterEmail: job.users.email,
                posterName: `${job.users.firstName || ''} ${job.users.lastName || ''}`.trim() || job.users.email,
                platformFee: paymentIntent.metadata.platformFee ? parseInt(paymentIntent.metadata.platformFee) / 100 : 0,
                taskerEarnings: paymentIntent.metadata.taskerEarnings ? parseInt(paymentIntent.metadata.taskerEarnings) / 100 : 0
              });
              console.log('✅ Invoice sent successfully for payment:', paymentIntent.id);
            } catch (invoiceError) {
              console.error('❌ Invoice generation failed for payment:', paymentIntent.id, invoiceError);
            }
          } else {
            console.error('❌ Cannot send invoice - missing job data or email for payment:', paymentIntent.id);
          }
          
          console.log('✅ Job payment completed for job:', jobId);
        } else {
          console.log('⚠️ Payment intent missing jobId metadata:', paymentIntent.id);
        }
      }
      
      // Handle payment intent failed
      if (event.type === 'payment_intent.payment_failed') {
        const paymentIntent = event.data.object;
        
        console.log('❌ Payment failed:', {
          id: paymentIntent.id,
          metadata: paymentIntent.metadata
        });
        
        if (paymentIntent.metadata.jobId) {
          const jobId = parseInt(paymentIntent.metadata.jobId);
          
          // Update job payment status
          await db.update(jobs)
            .set({
              paymentStatus: 'failed'
            })
            .where(eq(jobs.id, jobId));
        }
      }

      // Handle Connect account updates
      if (event.type === 'account.updated') {
        const account = event.data.object;
        console.log('🔗 Real Connect account updated:', {
          id: account.id,
          charges_enabled: account.charges_enabled,
          payouts_enabled: account.payouts_enabled,
          details_submitted: account.details_submitted,
          requirements: account.requirements
        });
        
        // Update our database record for the real Connect account
        try {
          await db.update(stripeAccounts)
            .set({
              chargesEnabled: account.charges_enabled || false,
              payoutsEnabled: account.payouts_enabled || false,
              onboardingComplete: account.details_submitted || false,
              accountStatus: account.charges_enabled ? 'active' : 'pending',
              updatedAt: new Date()
            })
            .where(eq(stripeAccounts.stripeAccountId, account.id));
          
          // Also update user record for quick access
          const [stripeAccountRecord] = await db.select()
            .from(stripeAccounts)
            .where(eq(stripeAccounts.stripeAccountId, account.id))
            .limit(1);
            
          if (stripeAccountRecord) {
            await db.update(users)
              .set({
                stripeConnectAccountStatus: account.charges_enabled ? 'active' : 'pending',
                stripeConnectOnboardingComplete: account.details_submitted || false,
                stripeConnectChargesEnabled: account.charges_enabled || false,
                stripeConnectPayoutsEnabled: account.payouts_enabled || false
              })
              .where(eq(users.id, stripeAccountRecord.userId));
              
            console.log(`✅ Real Connect account ${account.id} updated for user ${stripeAccountRecord.userId}`);
          }
          
          console.log('✅ Real Connect account status updated in database for:', account.id);
          
          // If account is now enabled, check for pending jobs that need payment processing
          if (account.charges_enabled) {
            console.log('🎯 Real Connect account now enabled for charges:', account.id);
            console.log('   Taskers can now receive payments automatically through Connect');
          }
        } catch (error) {
          console.error('❌ Failed to update real Connect account status:', error);
        }
      }

      // Handle successful transfers to Connect accounts
      if (event.type === 'transfer.created') {
        const transfer = event.data.object;
        console.log('💸 Transfer created to Connect account:', {
          id: transfer.id,
          amount: transfer.amount,
          destination: transfer.destination,
          metadata: transfer.metadata
        });
        
        // Log successful transfer for tracking
        if (transfer.metadata?.jobId) {
          console.log('✅ Payment transferred to tasker for job:', transfer.metadata.jobId);
        }
      }

      // Handle application fee collection
      if (event.type === 'application_fee.created') {
        const applicationFee = event.data.object;
        console.log('💰 Platform fee collected:', {
          id: applicationFee.id,
          amount: applicationFee.amount,
          originating_transaction: applicationFee.originating_transaction
        });
      }

      // Handle application fee refunds
      if (event.type === 'application_fee.refunded') {
        const applicationFee = event.data.object;
        console.log('💸 Platform fee refunded:', {
          id: applicationFee.id,
          amount_refunded: applicationFee.amount_refunded
        });
      }

      // Handle transfer failures
      if (event.type === 'transfer.failed') {
        const transfer = event.data.object;
        console.log('❌ Transfer failed to Connect account:', {
          id: transfer.id,
          amount: transfer.amount,
          destination: transfer.destination,
          failure_code: transfer.failure_code,
          failure_message: transfer.failure_message
        });
        
        if (transfer.metadata?.jobId) {
          console.log('⚠️ Failed payment transfer for job:', transfer.metadata.jobId);
        }
      }

      // Handle payout events for Connect accounts
      if (event.type === 'payout.created') {
        const payout = event.data.object;
        console.log('💳 Payout created for Connect account:', {
          id: payout.id,
          amount: payout.amount,
          arrival_date: payout.arrival_date,
          status: payout.status
        });
      }

      if (event.type === 'payout.failed') {
        const payout = event.data.object;
        console.log('❌ Payout failed for Connect account:', {
          id: payout.id,
          amount: payout.amount,
          failure_code: payout.failure_code,
          failure_message: payout.failure_message
        });
      }

      // Handle disputes
      if (event.type === 'charge.dispute.created') {
        const dispute = event.data.object;
        console.log('⚖️ Dispute created:', {
          id: dispute.id,
          amount: dispute.amount,
          reason: dispute.reason,
          status: dispute.status,
          charge: dispute.charge
        });
      }

      if (event.type === 'charge.dispute.updated') {
        const dispute = event.data.object;
        console.log('⚖️ Dispute updated:', {
          id: dispute.id,
          status: dispute.status,
          reason: dispute.reason
        });
      }

      if (event.type === 'charge.dispute.closed') {
        const dispute = event.data.object;
        console.log('⚖️ Dispute closed:', {
          id: dispute.id,
          status: dispute.status,
          reason: dispute.reason
        });
      }

      // Handle payment intent created
      if (event.type === 'payment_intent.created') {
        const paymentIntent = event.data.object;
        console.log('💳 Payment intent created:', {
          id: paymentIntent.id,
          amount: paymentIntent.amount,
          currency: paymentIntent.currency,
          status: paymentIntent.status
        });
      }

      // Handle payment intent canceled
      if (event.type === 'payment_intent.canceled') {
        const paymentIntent = event.data.object;
        console.log('❌ Payment intent canceled:', {
          id: paymentIntent.id,
          cancellation_reason: paymentIntent.cancellation_reason
        });
        
        if (paymentIntent.metadata.jobId) {
          const jobId = parseInt(paymentIntent.metadata.jobId);
          await db.update(jobs)
            .set({
              paymentStatus: 'canceled',
              status: 'open'
            })
            .where(eq(jobs.id, jobId));
          console.log('✅ Job payment canceled for job:', jobId);
        }
      }

      // Handle capability updates
      if (event.type === 'capability.updated') {
        const capability = event.data.object;
        console.log('🔧 Capability updated:', {
          id: capability.id,
          status: capability.status,
          account: capability.account
        });
      }

      // Handle transfer updates
      if (event.type === 'transfer.updated') {
        const transfer = event.data.object;
        console.log('💸 Transfer updated:', {
          id: transfer.id,
          status: transfer.status,
          amount: transfer.amount
        });
      }

      // Handle payout updates
      if (event.type === 'payout.updated') {
        const payout = event.data.object;
        console.log('💳 Payout updated:', {
          id: payout.id,
          status: payout.status,
          amount: payout.amount
        });
      }

      // Handle Connect account deauthorization
      if (event.type === 'account.application.deauthorized') {
        const application = event.data.object;
        console.log('🔐 Connect account deauthorized:', {
          id: application.id,
          name: application.name
        });
        
        try {
          await db.update(users)
            .set({
              stripeConnectAccountId: null,
              stripeConnectAccountStatus: null,
              stripeConnectOnboardingComplete: false,
              stripeConnectChargesEnabled: false,
              stripeConnectPayoutsEnabled: false
            })
            .where(eq(users.stripeConnectAccountId, application.id));
          
          console.log('✅ User Connect status updated for deauthorized account:', application.id);
        } catch (error) {
          console.error('❌ Failed to update user Connect status:', error);
        }
      }
      
      res.json({ received: true });
    } catch (err) {
      console.error('Webhook processing failed:', err);
      res.status(400).send(`Webhook Error: ${err}`);
    }
  });

  // Duplicate removed - already configured in registerRoutes

  // Serve uploaded files as static content
  app.use('/uploads', express.static('uploads'));

  // Test notification endpoint (bypasses auth for demonstration)
  app.get('/api/test/notifications', async (req: any, res) => {
    try {
      console.log('Test notification endpoint called');
      
      // Create test notification if none exist
      const testUserId = 1;
      const existingNotifications = await dataStorage.getUnifiedNotifications(testUserId);
      
      if (existingNotifications.length === 0) {
        console.log('Creating test notification');
        const testNotification = {
          id: `test-${Date.now()}`,
          type: 'general',
          userId: testUserId,
          title: 'Welcome to MiJobs',
          message: 'Your notification system is now working!',
          read: false,
          createdAt: new Date()
        };
        
        await dataStorage.createUnifiedNotification(testNotification);
      }
      
      const notifications = await dataStorage.getUnifiedNotifications(testUserId);
      console.log('Returning notifications:', notifications.length);
      
      res.json(notifications || []);
    } catch (error) {
      console.error('Error in test notifications endpoint:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });


  // Manual dispute email resend endpoint for debugging
  app.post('/api/resend-dispute-email', isAuthenticated, async (req, res) => {
    try {
      const { disputeId } = req.body;
      
      if (!disputeId) {
        return res.status(400).json({ error: 'Dispute ID is required' });
      }
      
      console.log(`🔄 Manually resending dispute email for dispute ID: ${disputeId}`);
      
      // Get dispute details
      const dispute = await dataStorage.getPaymentDispute(disputeId);
      if (!dispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }
      
      // Get job details
      const job = await dataStorage.getJob(dispute.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }
      
      // Get poster details
      const poster = await dataStorage.getUser(dispute.posterId);
      if (!poster) {
        return res.status(404).json({ error: 'Poster not found' });
      }
      
      // Resend the dispute email
      console.log('📧 Resending dispute email with current system...');
      const emailSent = await notificationService.sendDisputeEmail(dispute, job, poster, []);
      
      if (emailSent) {
        console.log('✅ Dispute email resent successfully');
        
        // Update the dispute record
        await dataStorage.updatePaymentDispute(disputeId, {
          supportEmailSent: true
        });
        
        res.json({ 
          success: true, 
          message: 'Dispute email resent successfully',
          disputeId: disputeId,
          timestamp: new Date().toISOString()
        });
      } else {
        console.log('❌ Failed to resend dispute email');
        res.status(500).json({ 
          success: false, 
          error: 'Failed to resend dispute email' 
        });
      }
      
    } catch (error) {
      console.error('❌ Error resending dispute email:', error);
      res.status(500).json({ 
        error: 'Failed to resend dispute email', 
        details: error instanceof Error ? error.message : 'Unknown error' 
      });
    }
  });

  // Australia Post Suburbs API endpoint
  app.get('/api/suburbs/search', async (req, res) => {
    try {
      const query = req.query.q as string;
      
      if (!query || query.length < 2) {
        return res.json({ localities: [] });
      }

      // Use Australia Post PAC API for authentic suburb data
      const response = await fetch(
        `https://digitalapi.auspost.com.au/postcode/search.json?q=${encodeURIComponent(query)}`,
        {
          headers: {
            'AUTH-KEY': process.env.AUSPOST_API_KEY || ''
          }
        }
      );

      if (!response.ok) {
        console.warn('Australia Post API response not ok:', response.status);
        return res.json({ localities: [] });
      }

      const data = await response.json();
      
      // Format the response to match our interface
      // Australia Post API returns data.localities.locality as an array
      const localities = data.localities?.locality?.map((loc: any) => ({
        name: loc.location,
        state: loc.state,
        postcode: loc.postcode.toString(),
        formatted: `${loc.location}, ${loc.state} ${loc.postcode}`
      })) || [];

      res.json({ localities });
    } catch (error) {
      console.error('Australia Post API error:', error);
      res.json({ localities: [] });
    }
  });

  // ===== D1+D2: HEALTH MONITORING & SYSTEM CHECKS (LOW RISK) =====
  
  // Initialize health monitoring system  
  const healthMonitor = HealthMonitor.getInstance();
  
  // Basic health check endpoint (public, no auth required)
  app.get('/health', async (req, res) => {
    try {
      const healthResult = await healthMonitor.performHealthCheck();
      
      // Return different status codes based on health
      const statusCode = healthResult.status === 'healthy' ? 200 : 
                        healthResult.status === 'degraded' ? 200 : 503;
      
      res.status(statusCode).json({
        status: healthResult.status,
        timestamp: healthResult.timestamp,
        uptime: healthResult.uptime
      });
    } catch (error) {
      res.status(503).json({
        status: 'unhealthy',
        timestamp: new Date().toISOString(),
        error: 'Health check failed'
      });
    }
  });

  // Detailed health monitoring endpoint (admin access)
  app.get('/api/admin/health', isAuthenticated, async (req: any, res) => {
    try {
      // Check if user has admin role
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const healthResult = await healthMonitor.performHealthCheck();
      res.json(healthResult);
    } catch (error) {
      handleErrorResponse(res, new AppError('HEALTH_CHECK_FAILED', 'Health monitoring failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // System metrics endpoint (admin access)
  app.get('/api/admin/metrics', isAuthenticated, async (req: any, res) => {
    try {
      // Check if user has admin role  
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const lastHealth = healthMonitor.getLastHealthCheck();
      if (!lastHealth) {
        // Perform fresh health check if none exists
        const healthResult = await healthMonitor.performHealthCheck();
        return res.json({ metrics: healthResult.metrics, services: healthResult.services });
      }

      res.json({ metrics: lastHealth.metrics, services: lastHealth.services });
    } catch (error) {
      handleErrorResponse(res, new AppError('METRICS_FAILED', 'Failed to retrieve system metrics'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // ===== D5: BACKUP SYSTEM ENDPOINTS (LOW RISK) =====
  
  // Initialize backup system
  const backupSystem = BackupSystem.getInstance();
  
  // Create backup endpoint (admin only)
  app.post('/api/admin/backup/create', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const config = req.body.config || {};
      const metadata = await backupSystem.createBackup(config);
      
      res.json({
        success: true,
        message: 'Backup created successfully',
        backup: metadata
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('BACKUP_FAILED', 'Failed to create backup'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // List backups endpoint (admin only)
  app.get('/api/admin/backup/list', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const backups = await backupSystem.listBackups();
      res.json({ backups });
    } catch (error) {
      handleErrorResponse(res, new AppError('BACKUP_LIST_FAILED', 'Failed to list backups'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Download backup endpoint (admin only)
  app.get('/api/admin/backup/download/:backupId', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const { backupId } = req.params;
      const backup = await backupSystem.getBackup(backupId);
      
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="${backupId}.json"`);
      res.json(backup);
    } catch (error) {
      handleErrorResponse(res, new AppError('BACKUP_DOWNLOAD_FAILED', 'Failed to download backup'), { 
        userId: req.user?.id,
        backupId: req.params.backupId,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // ===== D6: LOAD TESTING ENDPOINTS (LOW RISK) =====
  
  // Initialize load testing system
  const loadTester = LoadTester.getInstance();
  
  // Run quick load test (admin only)
  app.post('/api/admin/loadtest/quick', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const baseUrl = req.body.baseUrl || `http://localhost:${process.env.PORT || 5000}`;
      const config = LoadTester.getQuickTestConfig(baseUrl);
      
      console.log('🚀 Starting quick load test...');
      const result = await loadTester.runLoadTest(config);
      
      res.json({
        success: true,
        message: 'Quick load test completed',
        result
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('LOAD_TEST_FAILED', 'Load test failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Run stress test (admin only)  
  app.post('/api/admin/loadtest/stress', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const baseUrl = req.body.baseUrl || `http://localhost:${process.env.PORT || 5000}`;
      const config = LoadTester.getStressTestConfig(baseUrl);
      
      console.log('💪 Starting stress test...');
      const result = await loadTester.runLoadTest(config);
      
      res.json({
        success: true,
        message: 'Stress test completed',
        result
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('STRESS_TEST_FAILED', 'Stress test failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Custom load test (admin only)
  app.post('/api/admin/loadtest/custom', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const config = req.body.config;
      if (!config) {
        return handleErrorResponse(res, new AppError('INVALID_REQUEST', 'Load test config required'), { userId: req.user?.id });
      }
      
      console.log('⚙️ Starting custom load test...');
      const result = await loadTester.runLoadTest(config);
      
      res.json({
        success: true,
        message: 'Custom load test completed',
        result
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('CUSTOM_LOAD_TEST_FAILED', 'Custom load test failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // ===== D3+D4: ENVIRONMENT & DATABASE SECURITY HARDENING (MEDIUM RISK) =====
  
  // Initialize security systems
  const environmentSecurity = EnvironmentSecurity.getInstance();
  const databaseSecurity = DatabaseSecurity.getInstance();
  
  // Environment security audit (admin only)
  app.get('/api/admin/security/environment', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const audit = await environmentSecurity.performSecurityAudit();
      res.json({
        success: true,
        audit
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('SECURITY_AUDIT_FAILED', 'Environment security audit failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Database security audit (admin only)
  app.get('/api/admin/security/database', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const audit = await databaseSecurity.performSecurityAudit();
      res.json({
        success: true,
        audit
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('DATABASE_AUDIT_FAILED', 'Database security audit failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Comprehensive security overview (admin only)
  app.get('/api/admin/security/overview', isAuthenticated, async (req: any, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return handleErrorResponse(res, new AppError(SecurityErrors.ACCESS_DENIED, 'Admin access required'), { userId: req.user?.id });
      }

      const [envAudit, dbAudit] = await Promise.all([
        environmentSecurity.performSecurityAudit(),
        databaseSecurity.performSecurityAudit()
      ]);

      res.json({
        success: true,
        overview: {
          environment: envAudit,
          database: dbAudit,
          overallStatus: envAudit.environmentStatus === 'critical' || dbAudit.connectionStatus === 'critical' ? 'critical' :
                        envAudit.environmentStatus === 'warning' || dbAudit.connectionStatus === 'warning' ? 'warning' : 'secure',
          timestamp: new Date().toISOString()
        }
      });
    } catch (error) {
      handleErrorResponse(res, new AppError('SECURITY_OVERVIEW_FAILED', 'Security overview failed'), { 
        userId: req.user?.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Legacy auth routes removed - using Clerk authentication only

  /**
   * Middleware to verify Firebase ID tokens in incoming requests
   */
  async function verifyFirebaseIdToken(req: Request, res: Response, next: NextFunction) {
    console.log('🔐 [AUTH] Starting Firebase ID token verification...');
    
    // 1. Extract the Authorization header
    const authHeader = req.headers.authorization;
    console.log('🔍 [AUTH] Authorization header present:', !!authHeader);

    // 2. Parse the ID token from Authorization header with robust, case-insensitive regex
    const tokenMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
    const idToken = tokenMatch?.[1]?.trim();
    
    if (!idToken) {
      console.log('❌ [AUTH] No valid Bearer token found in Authorization header');
      return res.status(401).json({ 
        error: 'Unauthorized: No Firebase ID token provided or invalid format.',
        authenticated: false 
      });
    }
    
    console.log('🎫 [AUTH] ID token extracted, length:', idToken.length);

    try {
      // 4. Verify the ID token using Firebase Admin SDK
      const decodedToken = await admin.auth().verifyIdToken(idToken, true);
      console.log('✅ [AUTH] Firebase ID token verified successfully');
      console.log('👤 [AUTH] User UID:', decodedToken.uid);
      console.log('📧 [AUTH] User email:', decodedToken.email);

      // 5. Attach decoded token to request object
      (req as any).firebaseUser = decodedToken;

      // 6. Proceed to next middleware/route handler
      next();

    } catch (error: any) {
      console.error('❌ [AUTH] Firebase ID token verification failed:', error);

      // 7. Handle specific token verification errors
      if (error.code === 'auth/id-token-revoked') {
        return res.status(401).json({ 
          error: 'Unauthorized: Firebase ID token has been revoked.',
          authenticated: false 
        });
      } else if (error.code === 'auth/id-token-expired') {
        return res.status(401).json({ 
          error: 'Unauthorized: Firebase ID token has expired. Please reauthenticate.',
          authenticated: false 
        });
      }
      
      return res.status(401).json({ 
        error: 'Unauthorized: Invalid Firebase ID token.',
        authenticated: false 
      });
    }
  }

  // Apply verification middleware to the firebase-session endpoint
  app.post('/api/auth/firebase-session', verifyFirebaseIdToken, async (req: Request, res: Response) => {
    console.log('🚀 [FIREBASE-SESSION] ENDPOINT ENTRY - Request received');
    console.log('🎯 [SESSION] Processing firebase-session request...');
    
    try {
      // Token is already verified by middleware - user data is in req.firebaseUser
      const firebaseUser = (req as any).firebaseUser;
      
      console.log('👤 [SESSION] Verified Firebase user:', {
        uid: firebaseUser.uid,
        email: firebaseUser.email,
        emailVerified: firebaseUser.email_verified
      });

      // SECURITY: Use only Firebase token data, not request body data
      const { uid: firebaseUid, email, email_verified } = firebaseUser;
      
      if (!firebaseUid || !email) {
        return res.status(400).json({ error: 'Firebase token missing required claims (uid, email)' });
      }
      
      // Optional: Require email verification
      if (!email_verified) {
        console.log('⚠️ User attempting login with unverified email:', email);
        // You may choose to allow or block unverified emails based on your requirements
      }
      
      console.log('🔍 Looking up user for Firebase UID:', firebaseUid, 'Email:', email);
      
      // Find user by Firebase UID first, then by email as fallback
      let user = await dataStorage.getUserByFirebaseUid(firebaseUid);
      if (!user) {
        user = await dataStorage.getUserByEmail(email);
      }
      
      if (!user) {
        console.log('❌ User not found for Firebase UID:', firebaseUid, 'Email:', email);
        return res.status(404).json({ error: 'User not found' });
      }
      
      // Update user with Firebase UID if missing
      if (!user.firebaseUid && firebaseUid) {
        console.log('🔄 Updating user with Firebase UID:', user.id);
        await dataStorage.updateUser(user.id, { firebaseUid });
        user = await dataStorage.getUser(user.id);
      }
      
      // Add detailed logging before session establishment
      console.log('👤 [SESSION] User object before logIn:', {
        id: user.id,
        email: user.email,
        firebaseUid: user.firebaseUid,
        hasPassword: !!user.password,
        userType: typeof user,
        userKeys: Object.keys(user)
      });
      
      // Establish backend session using Passport
      req.logIn(user, (err) => {
        if (err) {
          console.error('❌ [SESSION] Session establishment failed:', err);
          console.error('❌ [SESSION] Error details:', JSON.stringify(err, null, 2));
          return res.status(500).json({ error: 'Session establishment failed' });
        }
        
        console.log('✅ [SESSION] req.logIn completed successfully');
        console.log('🔍 [SESSION] Post-logIn session state:', {
          isAuthenticated: req.isAuthenticated(),
          hasUser: !!req.user,
          sessionID: req.sessionID,
          userId: req.user?.id
        });
        
        // IMPORTANT: Save the session explicitly for reliable persistence
        req.session.save((saveErr) => {
          if (saveErr) {
            console.error('❌ [SESSION] Session save failed:', saveErr);
            return res.status(500).json({ error: 'Session save failed' });
          }
          
          console.log('✅ [SESSION] Session saved successfully');
          console.log('🔍 [SESSION] Final session state:', {
            isAuthenticated: req.isAuthenticated(),
            hasUser: !!req.user,
            sessionID: req.sessionID,
            userId: req.user?.id,
            sessionKeys: Object.keys(req.session)
          });
          
          console.log('✅ Firebase session bridge successful:', { id: user.id, email: user.email, firebaseUid });
          const { password, ...userWithoutPassword } = user;
          res.json({ user: userWithoutPassword, authenticated: true });
        });
      });
      
    } catch (error: any) {
      console.error('❌ Firebase session bridge error:', error);
      res.status(500).json({ error: 'Session bridge failed' });
    }
  });

  // Session status validation endpoint for development and debugging
  app.get('/api/auth/session-status', (req: Request, res: Response) => {
    const sessionInfo = {
      authenticated: req.isAuthenticated(),
      hasSession: !!req.session,
      hasUser: !!req.user,
      userId: req.user?.id,
      sessionId: req.sessionID,
      userEmail: req.user?.email,
      timestamp: new Date().toISOString()
    };
    
    console.log('🔍 [SESSION STATUS] Session validation requested:', sessionInfo);
    res.json(sessionInfo);
  });

  app.get('/api/auth/me', async (req: any, res) => {
    try {
      if (req.isAuthenticated() && req.user) {
        const { password, ...userWithoutPassword } = req.user;
        
        // Transform snake_case database fields to camelCase for frontend compatibility
        const camelCaseUser = {
          ...userWithoutPassword,
          firstName: userWithoutPassword.first_name,
          lastName: userWithoutPassword.last_name,
          profileImage: userWithoutPassword.profile_image,
          userType: userWithoutPassword.user_type,
          profileImageUrl: userWithoutPassword.profile_image_url,
          isVerifiedProfessional: userWithoutPassword.is_verified_professional,
          availableRoles: userWithoutPassword.available_roles,
          currentRole: userWithoutPassword.current_role,
          currentTier: userWithoutPassword.current_tier,
          emailVerified: userWithoutPassword.email_verified,
          stripeConnectAccountId: userWithoutPassword.stripe_connect_account_id,
          stripeConnectAccountStatus: userWithoutPassword.stripe_connect_account_status,
          stripeConnectOnboardingComplete: userWithoutPassword.stripe_connect_onboarding_complete,
          stripeConnectChargesEnabled: userWithoutPassword.stripe_connect_charges_enabled,
          stripeConnectPayoutsEnabled: userWithoutPassword.stripe_connect_payouts_enabled,
          createdAt: userWithoutPassword.created_at,
          updatedAt: userWithoutPassword.updated_at
        };
        
        return res.json({ user: camelCaseUser, authenticated: true });
      }
      res.status(401).json({ error: 'Authentication required' });
    } catch (error: any) {
      console.error('❌ Auth check error:', error);
      res.status(500).json({ error: 'Authentication error' });
    }
  });

  // User profile endpoint - placeholder for Firebase auth
  app.get("/api/user/profile/:userId", async (req, res) => {
    try {
      // Placeholder endpoint - will be replaced with Firebase auth
      res.status(401).json({ error: 'Authentication required' });
    } catch (error: any) {
      console.error('❌ Profile fetch error:', error);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // Profile update endpoint
  app.put('/api/auth/profile', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const updates = req.body;
      
      // Remove sensitive fields that shouldn't be updated via this endpoint
      delete updates.id;
      delete updates.password;
      delete updates.email;
      
      // Handle field mappings
      if (updates.avatar) {
        updates.profileImage = updates.avatar;
        delete updates.avatar;
      }
      
      // Handle location field mapping to suburb
      if (updates.location) {
        updates.suburb = updates.location;
        delete updates.location;
      }
      
      const updatedUser = await dataStorage.updateUser(userId, updates);
      if (!updatedUser) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      // Invalidate the user session to force refresh
      req.user = updatedUser;
      
      const { password, ...userWithoutPassword } = updatedUser;
      res.json({ message: 'Profile updated successfully', user: userWithoutPassword });
    } catch (error) {
      console.error('Error updating profile:', error);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  });

  // User routes
  app.get('/api/users/profile', isAuthenticated, async (req: any, res) => {
    try {
      const user = await dataStorage.getUser(req.user?.id || 0);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      const { password, ...userWithoutPassword } = user;
      res.json(userWithoutPassword);
    } catch (error) {
      console.error('Error fetching user profile:', error);
      res.status(500).json({ error: 'Failed to fetch profile' });
    }
  });

  // Get user profile by ID (full profile information)
  app.get("/api/users/:id/profile", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const role = req.query.role as string; // Optional role parameter
      
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }
      
      const user = await dataStorage.getUser(id);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      // Return profile information (exclude password but include more details)
      const { password, ...profileInfo } = user;
      
      // Always calculate job completion stats for profile view
      try {
        // Get jobs completed as tasker
        const completedJobsAsTasker = await db
          .select()
          .from(jobs)
          .where(and(
            eq(jobs.assignedTaskerId, id),
            eq(jobs.status, 'completed')
          ));
        
        // Get jobs completed as poster  
        const completedJobsAsPoster = await db
          .select()
          .from(jobs)
          .where(and(
            eq(jobs.userId, id),
            eq(jobs.status, 'completed')
          ));
        
        // Total jobs completed (either as tasker or poster)
        const totalJobs = completedJobsAsTasker.length + completedJobsAsPoster.length;
        
        (profileInfo as any).totalJobs = totalJobs;
        
      } catch (jobStatsError) {
        console.error('Error calculating job completion stats:', jobStatsError);
        (profileInfo as any).totalJobs = 0;
      }
      
      // If role is specified, add role-specific statistics
      if (role && (role === 'poster' || role === 'tasker')) {
        try {
          const roleStats = await getRoleSpecificStats(id, role);
          (profileInfo as any).roleSpecific = roleStats;
        } catch (statsError) {
          console.error('Error fetching role-specific stats:', statsError);
          // Continue without role-specific stats
        }
      }
      
      res.json(profileInfo);
    } catch (error) {
      console.error("Error fetching user profile:", error);
      res.status(500).json({ error: "Failed to fetch user profile" });
    }
  });

  // Helper function to get role-specific statistics
  async function getRoleSpecificStats(userId: number, role: 'poster' | 'tasker') {
    if (role === 'poster') {
      // Get poster-specific stats
      const postedJobs = await dataStorage.getJobsByUser(userId);
      const completedJobsAsPoser = postedJobs.filter(job => job.status === 'completed');
      const totalSpent = completedJobsAsPoser.reduce((sum, job) => sum + (job.finalPrice || 0), 0);
      
      // Get reviews received as a poster
      const posterReviews = await db
        .select({
          rating: reviews.rating,
          comment: reviews.comment,
          createdAt: reviews.createdAt,
          reviewer: {
            id: users.id,
            firstName: users.firstName,
            lastName: users.lastName,
            profileImage: users.profileImage
          },
          job: {
            id: jobs.id,
            title: jobs.title,
            category: jobs.category
          }
        })
        .from(reviews)
        .innerJoin(jobs, eq(reviews.jobId, jobs.id))
        .innerJoin(users, eq(reviews.reviewerId, users.id))
        .where(and(
          eq(jobs.userId, userId), // Job posted by this user
          ne(reviews.reviewerId, userId) // Review not by this user (review of the poster)
        ))
        .orderBy(desc(reviews.createdAt));

      const averageRating = posterReviews.length > 0 
        ? posterReviews.reduce((sum, review) => sum + review.rating, 0) / posterReviews.length 
        : 0;

      return {
        role: 'poster',
        totalJobsPosted: postedJobs.length,
        completedJobs: completedJobsAsPoser.length,
        totalSpent,
        averageRating,
        totalReviews: posterReviews.length,
        reviews: posterReviews
      };
    } else {
      // Get tasker-specific stats
      const completedJobsAsTasker = await db
        .select()
        .from(jobs)
        .where(and(
          eq(jobs.assignedTaskerId, userId),
          eq(jobs.status, 'completed')
        ));
      
      const totalEarned = completedJobsAsTasker.reduce((sum, job) => sum + ((job.finalPrice || 0) * 0.88), 0); // 88% after 12% platform fee
      
      // Get reviews received as a tasker
      const taskerReviews = await db
        .select({
          rating: reviews.rating,
          comment: reviews.comment,
          createdAt: reviews.createdAt,
          reviewer: {
            id: users.id,
            firstName: users.firstName,
            lastName: users.lastName,
            profileImage: users.profileImage
          },
          job: {
            id: jobs.id,
            title: jobs.title,
            category: jobs.category
          }
        })
        .from(reviews)
        .innerJoin(jobs, eq(reviews.jobId, jobs.id))
        .innerJoin(users, eq(reviews.reviewerId, users.id))
        .where(and(
          eq(jobs.assignedTaskerId, userId), // Job assigned to this user
          ne(reviews.reviewerId, userId) // Review not by this user (review of the tasker)
        ))
        .orderBy(desc(reviews.createdAt));

      const averageRating = taskerReviews.length > 0 
        ? taskerReviews.reduce((sum, review) => sum + review.rating, 0) / taskerReviews.length 
        : 0;

      return {
        role: 'tasker',
        totalJobsCompleted: completedJobsAsTasker.length,
        totalEarned,
        averageRating,
        totalReviews: taskerReviews.length,
        reviews: taskerReviews
      };
    }
  }

  // Get user by ID (for poster information)
  app.get("/api/users/:id", async (req, res) => {
    try {
      const idParam = req.params.id;
      let user;
      
      // Check if it's a Firebase UID (string) or database ID (number)
      const id = parseInt(idParam);
      if (isNaN(id)) {
        // It's a Firebase UID, look up user by Firebase UID
        user = await dataStorage.getUserByFirebaseUid(idParam);
      } else {
        // It's a numeric database ID
        user = await dataStorage.getUser(id);
      }
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      // Return public user information only (exclude sensitive data)
      const { password, email, phone, ...publicUserInfo } = user;
      res.json(publicUserInfo);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ error: "Failed to fetch user" });
    }
  });

  // Get user rating by ID
  app.get('/api/users/:id/rating', async (req, res) => {
    try {
      const idParam = req.params.id;
      let user;
      
      // Check if it's a Firebase UID (string) or database ID (number)
      const userId = parseInt(idParam);
      if (isNaN(userId)) {
        // It's a Firebase UID, look up user by Firebase UID
        user = await dataStorage.getUserByFirebaseUid(idParam);
      } else {
        // It's a numeric database ID
        user = await dataStorage.getUser(userId);
      }
      
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      // Get user's overall rating from their reviews
      const rating = user.rating || 0;
      
      res.json({ rating });
    } catch (error) {
      console.error("Error fetching user rating:", error);
      res.status(500).json({ error: "Failed to fetch user rating" });
    }
  });

  // Get review status for both poster and tasker perspectives
  app.get('/api/reviews/status', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      
      // Get jobs where user is poster
      const posterJobs = await dataStorage.getJobsByUser(userId);
      // Get jobs where user is tasker
      const taskerJobs = await dataStorage.getJobsByTasker(userId);
      
      const reviewStatuses: Record<number, {posterReviewed: boolean, taskerReviewed: boolean}> = {};
      
      // Check review status for poster jobs
      for (const job of posterJobs) {
        const reviews = await dataStorage.getReviewsByJobId(job.id);
        const posterReview = reviews.find(review => review.reviewerId === userId);
        const taskerReview = reviews.find(review => review.reviewerId === job.assignedTaskerId);
        
        reviewStatuses[job.id] = {
          posterReviewed: !!posterReview,
          taskerReviewed: !!taskerReview
        };
      }
      
      // Check review status for tasker jobs
      for (const job of taskerJobs) {
        if (!reviewStatuses[job.id]) {
          const reviews = await dataStorage.getReviewsByJobId(job.id);
          const posterReview = reviews.find(review => review.reviewerId === job.userId);
          const taskerReview = reviews.find(review => review.reviewerId === userId);
          
          reviewStatuses[job.id] = {
            posterReviewed: !!posterReview,
            taskerReviewed: !!taskerReview
          };
        }
      }
      
      res.json(reviewStatuses);
    } catch (error) {
      console.error('Error fetching review status:', error);
      res.status(500).json({ error: 'Failed to fetch review status' });
    }
  });

  // Create bidirectional review system (poster reviews tasker, tasker reviews poster)
  app.post('/api/reviews', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId, rating, comment } = req.body;
      const reviewerId = req.user.id;

      if (!jobId || !rating || rating < 1 || rating > 5) {
        return res.status(400).json({ error: 'Job ID and valid rating (1-5) are required' });
      }

      // Get job details
      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Verify job is completed
      if (!['completed', 'completed_by_tasker', 'payment_released'].includes(job.status)) {
        return res.status(400).json({ error: 'Can only review completed jobs' });
      }

      // Determine if reviewer is poster or tasker
      const isPoster = job.userId === reviewerId;
      const isTasker = job.assignedTaskerId === reviewerId;

      if (!isPoster && !isTasker) {
        return res.status(403).json({ error: 'Only job participants can leave reviews' });
      }

      if (!job.assignedTaskerId || !job.userId) {
        return res.status(400).json({ error: 'Job must have both poster and assigned tasker' });
      }

      // Check if review already exists from this reviewer
      const existingReviews = await dataStorage.getReviewsByJobId(jobId);
      const existingReview = existingReviews.find(review => review.reviewerId === reviewerId);
      if (existingReview) {
        return res.status(400).json({ error: 'Review already submitted for this job' });
      }

      // Determine reviewee based on reviewer role
      const revieweeId = isPoster ? job.assignedTaskerId : job.userId;
      const reviewerRole = isPoster ? 'poster' : 'tasker';
      const revieweeRole = isPoster ? 'tasker' : 'poster';

      // Create the review
      const newReview = await dataStorage.createReview({
        jobId,
        reviewerId,
        revieweeId,
        rating,
        comment
      });

      // Update the reviewee's rating (both posters and taskers can receive ratings)
      if (isPoster) {
        // Poster reviewing tasker
        await dataStorage.updateTaskerRating(job.assignedTaskerId);
      } else {
        // Tasker reviewing poster - update poster's rating
        await dataStorage.updatePosterRating(job.userId);
      }

      // Get reviewer name for notification
      const reviewer = await dataStorage.getUser(reviewerId);
      const reviewerName = reviewer ? `${reviewer.firstName} ${reviewer.lastName}` : (isPoster ? 'A client' : 'A tasker');

      // Create notification for reviewee
      await dataStorage.createUnifiedNotification({
        id: `review_${newReview.id}_${Date.now()}`,
        userId: revieweeId,
        type: 'review_received',
        title: 'New Review Received',
        message: `${reviewerName} left you a ${rating}-star review for "${job.title}"`,
        metadata: JSON.stringify({
          jobId,
          reviewId: newReview.id,
          rating,
          comment,
          reviewerRole
        }),
        read: false
      });

      // Send real-time notification
      if ((global as any).sendNotification) {
        (global as any).sendNotification(revieweeId, {
          type: 'review_received',
          title: 'New Review Received',
          message: `${reviewerName} left you a ${rating}-star review for "${job.title}"`,
          jobId,
          reviewId: newReview.id,
          rating,
          comment,
          reviewerRole
        });
      }

      // Broadcast rating update to all connected users via WebSocket
      const updatedUserRating = await dataStorage.getUserRating(revieweeId);
      connectedUsers.forEach((userSocket, userId) => {
        if (userSocket.readyState === WebSocket.OPEN) {
          userSocket.send(JSON.stringify({
            type: 'rating_updated',
            userId: revieweeId,
            newRating: updatedUserRating,
            timestamp: new Date().toISOString()
          }));
        }
      });

      res.json({ 
        success: true, 
        review: newReview,
        message: `Review submitted successfully and ${revieweeRole} has been notified`
      });

    } catch (error) {
      console.error('Error creating review:', error);
      res.status(500).json({ error: 'Failed to create review' });
    }
  });

  // Get all reviews for the platform
  app.get('/api/reviews/all', async (req, res) => {
    try {
      // Get all reviews with proper joins
      const allReviews = await db
        .select({
          id: reviews.id,
          rating: reviews.rating,
          comment: reviews.comment,
          createdAt: reviews.createdAt,
          jobId: reviews.jobId,
          reviewerId: reviews.reviewerId,
          revieweeId: reviews.revieweeId,
          jobTitle: jobs.title,
          jobCategory: jobs.category
        })
        .from(reviews)
        .innerJoin(jobs, eq(reviews.jobId, jobs.id))
        .orderBy(desc(reviews.createdAt));

      // Get reviewer and reviewee details separately
      const formattedReviews = await Promise.all(
        allReviews.map(async (review) => {
          const [reviewer, reviewee] = await Promise.all([
            dataStorage.getUser(review.reviewerId),
            dataStorage.getUser(review.revieweeId)
          ]);

          return {
            id: review.id,
            rating: review.rating,
            comment: review.comment,
            createdAt: review.createdAt,
            reviewer: {
              id: reviewer?.id || review.reviewerId,
              firstName: reviewer?.firstName || 'Unknown',
              lastName: reviewer?.lastName || 'User',
              profileImage: reviewer?.profileImage || null
            },
            reviewee: {
              id: reviewee?.id || review.revieweeId,
              firstName: reviewee?.firstName || 'Unknown',
              lastName: reviewee?.lastName || 'User',
              profileImage: reviewee?.profileImage || null
            },
            job: {
              id: review.jobId,
              title: review.jobTitle,
              category: review.jobCategory
            }
          };
        })
      );

      res.json(formattedReviews);
    } catch (error) {
      console.error('Error fetching all reviews:', error);
      res.status(500).json({ error: 'Failed to fetch all reviews' });
    }
  });

  // Get all users with their ratings and stats
  app.get('/api/users/with-ratings', async (req, res) => {
    try {
      // Get all users who have received reviews
      const usersWithReviews = await db
        .select({
          id: users.id,
          firstName: users.firstName,
          lastName: users.lastName,
          profileImage: users.profileImage,
          reviewCount: sql<number>`COUNT(${reviews.id})`.as('review_count'),
          averageRating: sql<number>`AVG(${reviews.rating})`.as('average_rating')
        })
        .from(users)
        .innerJoin(reviews, eq(users.id, reviews.revieweeId))
        .groupBy(users.id, users.firstName, users.lastName, users.profileImage)
        .orderBy(sql`AVG(${reviews.rating}) DESC`);

      // Get completed job counts for each user
      const usersWithStats = await Promise.all(
        usersWithReviews.map(async (user) => {
          // Count completed jobs as both poster and tasker
          const [completedAsPoster] = await db
            .select({ count: sql<number>`COUNT(*)`.as('count') })
            .from(jobs)
            .where(and(
              eq(jobs.userId, user.id),
              eq(jobs.status, 'completed')
            ));

          const [completedAsTasker] = await db
            .select({ count: sql<number>`COUNT(*)`.as('count') })
            .from(jobs)
            .where(and(
              eq(jobs.assignedTaskerId, user.id),
              eq(jobs.status, 'completed')
            ));

          return {
            id: user.id,
            firstName: user.firstName,
            lastName: user.lastName,
            profileImage: user.profileImage,
            rating: Number(user.averageRating) || 0,
            totalReviews: Number(user.reviewCount) || 0,
            completedJobs: (completedAsPoster?.count || 0) + (completedAsTasker?.count || 0)
          };
        })
      );

      res.json(usersWithStats);
    } catch (error) {
      console.error('Error fetching users with ratings:', error);
      res.status(500).json({ error: 'Failed to fetch users with ratings' });
    }
  });

  // Get user reviews and rating summary
  app.get('/api/users/:id/reviews', async (req, res) => {
    try {
      const userId = parseInt(req.params.id);
      
      if (isNaN(userId)) {
        return res.status(400).json({ error: 'Invalid user ID' });
      }
      
      const user = await dataStorage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Get all reviews for this user (where they are the reviewee)
      let reviews = [];
      try {
        reviews = await dataStorage.getReviewsForUser(userId);
      } catch (reviewError) {
        console.error('Error fetching reviews:', reviewError);
        reviews = [];
      }
      
      // Get review statistics
      const totalReviews = reviews.length;
      const averageRating = totalReviews > 0 
        ? reviews.reduce((sum, review) => sum + review.rating, 0) / totalReviews 
        : 0;
      
      // Calculate rating distribution
      const ratingDistribution = {
        5: reviews.filter(r => r.rating === 5).length,
        4: reviews.filter(r => r.rating === 4).length,
        3: reviews.filter(r => r.rating === 3).length,
        2: reviews.filter(r => r.rating === 2).length,
        1: reviews.filter(r => r.rating === 1).length,
      };

      // Get detailed reviews with reviewer information
      const detailedReviews = await Promise.all(
        reviews.slice(0, 10).map(async (review) => {
          try {
            const reviewer = await dataStorage.getUser(review.reviewerId);
            const job = await dataStorage.getJob(review.jobId);
            
            return {
              id: review.id,
              rating: review.rating,
              comment: review.comment,
              createdAt: review.createdAt,
              reviewer: reviewer ? {
                id: reviewer.id,
                firstName: reviewer.firstName,
                lastName: reviewer.lastName,
                profileImage: reviewer.profileImage
              } : null,
              job: job ? {
                id: job.id,
                title: job.title,
                category: job.category
              } : null
            };
          } catch (detailError) {
            console.error('Error fetching review details:', detailError);
            return {
              id: review.id,
              rating: review.rating,
              comment: review.comment,
              createdAt: review.createdAt,
              reviewer: null,
              job: null
            };
          }
        })
      );

      res.json({
        totalReviews,
        averageRating: Math.round(averageRating * 10) / 10,
        ratingDistribution,
        reviews: detailedReviews
      });
    } catch (error) {
      console.error('Error fetching user reviews:', error);
      res.status(500).json({ error: 'Failed to fetch user reviews' });
    }
  });

  app.patch('/api/users/profile', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const updates = req.body;
      
      // Remove sensitive fields that shouldn't be updated via this endpoint
      delete updates.id;
      delete updates.password;
      delete updates.email;
      
      const updatedUser = await dataStorage.updateUser(userId, updates);
      if (!updatedUser) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      const { password, ...userWithoutPassword } = updatedUser;
      res.json(userWithoutPassword);
    } catch (error) {
      console.error('Error updating profile:', error);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  });

  // Image upload route for messaging
  app.post('/api/upload/image', isAuthenticated, upload.single('image'), async (req: any, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No image file provided' });
      }

      // Return the file path that can be accessed via static serving
      const imageUrl = `/uploads/${req.file.filename}`;
      
      res.json({ 
        imageUrl,
        filename: req.file.filename,
        originalname: req.file.originalname,
        size: req.file.size
      });
    } catch (error) {
      console.error('Error uploading image:', error);
      res.status(500).json({ error: 'Failed to upload image' });
    }
  });

  // Job routes
  app.get('/api/jobs', async (req, res) => {
    try {
      const filters = req.query as { category?: string; subcategory?: string; location?: string; budget?: string };
      const jobs = await dataStorage.getJobs(filters);
      
      // Add proposal counts (poster profile data is already included from getJobs JOIN)
      const enhancedJobs = await Promise.all(jobs.map(async (job) => {
        try {
          const proposals = await dataStorage.getProposalsByJob(job.id);
          
          return {
            ...job,
            // Use the poster data already provided by getJobs() JOIN query
            // posterProfileImage, posterFirstName, posterLastName are already in job object
            posterVerified: job.posterVerified || false, // Add verified status if missing
            proposalCount: proposals.length
          };
        } catch (err) {
          console.error(`Error fetching proposal count for job ${job.id}:`, err);
          return {
            ...job,
            posterVerified: false,
            proposalCount: 0
          };
        }
      }));
      
      res.json(enhancedJobs);
    } catch (error) {
      console.error('Error fetching jobs:', error);
      res.status(500).json({ error: 'Failed to fetch jobs' });
    }
  });

  // =============================================================================
  // FIX 2: Dashboard Route Protection (Add before dashboard routes)
  // =============================================================================
  
  // Add this middleware BEFORE dashboard routes to prevent logout triggers
  app.use('/api/jobs/stats', (req, res, next) => {
    console.log('🏠 Dashboard access check:', {
      path: req.path,
      method: req.method,
      hasSession: !!req.session,
      hasUser: !!req.user,
      isAuth: req.isAuthenticated?.(),
      userEmail: req.user?.email
    });
    
    // CRITICAL: Do NOT call req.logout() here - just check auth status
    if (!req.isAuthenticated || !req.isAuthenticated()) {
      console.log('❌ Dashboard access denied - not authenticated');
      return res.status(401).json({
        error: 'Authentication required',
        message: 'Please log in to access dashboard',
        redirectTo: '/login'
      });
    }
    
    if (!req.user) {
      console.log('❌ Dashboard access denied - no user in session');
      return res.status(401).json({
        error: 'User session invalid',
        message: 'Session expired, please log in again',
        redirectTo: '/login'
      });
    }
    
    console.log('✅ Dashboard access granted for:', req.user.email);
    next();
  });

  app.use('/api/jobs/my-jobs', (req, res, next) => {
    console.log('🏠 Dashboard access check:', {
      path: req.path,
      method: req.method,
      hasSession: !!req.session,
      hasUser: !!req.user,
      isAuth: req.isAuthenticated?.(),
      userEmail: req.user?.email
    });
    
    if (!req.isAuthenticated || !req.isAuthenticated()) {
      console.log('❌ Dashboard access denied - not authenticated');
      return res.status(401).json({
        error: 'Authentication required',
        message: 'Please log in to access dashboard',
        redirectTo: '/login'
      });
    }
    
    if (!req.user) {
      console.log('❌ Dashboard access denied - no user in session');
      return res.status(401).json({
        error: 'User session invalid',
        message: 'Session expired, please log in again',
        redirectTo: '/login'
      });
    }
    
    console.log('✅ Dashboard access granted for:', req.user.email);
    next();
  });

  app.use('/api/tasker/*', (req, res, next) => {
    console.log('🏠 Dashboard access check:', {
      path: req.path,
      method: req.method,
      hasSession: !!req.session,
      hasUser: !!req.user,
      isAuth: req.isAuthenticated?.(),
      userEmail: req.user?.email
    });
    
    if (!req.isAuthenticated || !req.isAuthenticated()) {
      console.log('❌ Dashboard access denied - not authenticated');
      return res.status(401).json({
        error: 'Authentication required',
        message: 'Please log in to access dashboard',
        redirectTo: '/login'
      });
    }
    
    if (!req.user) {
      console.log('❌ Dashboard access denied - no user in session');
      return res.status(401).json({
        error: 'User session invalid',
        message: 'Session expired, please log in again',
        redirectTo: '/login'
      });
    }
    
    console.log('✅ Dashboard access granted for:', req.user.email);
    next();
  });

  // =============================================================================
  // FIX 3: Session Health Monitor (Add for session state monitoring)
  // =============================================================================
  
  // Add this middleware to monitor session health without breaking anything
  app.use((req, res, next) => {
    // Only log for important routes to avoid spam
    const importantRoutes = ['/api/dashboard', '/api/auth', '/api/jobs', '/api/tasker'];
    const shouldLog = importantRoutes.some(route => req.path.startsWith(route));
    
    if (shouldLog) {
      console.log('🔍 Session health check:', {
        path: req.path,
        method: req.method,
        sessionExists: !!req.session,
        userExists: !!req.user,
        sessionID: req.sessionID?.substring(0, 8) + '...',
        timestamp: new Date().toISOString()
      });
      
      // Check for session middleware issues
      if (req.path.startsWith('/api/') && !req.session) {
        console.error('⚠️ Missing session middleware for:', req.path);
      }
    }
    
    next();
  });

  // Get job statistics for current user (must be before /api/jobs/:id)
  app.get("/api/jobs/stats", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      
      if (!userId || isNaN(userId)) {
        console.error("Invalid user ID in job stats request:", userId);
        return res.status(400).json({ error: "Invalid user ID" });
      }
      
      const jobs = await dataStorage.getJobsByUser(userId);
      
      let totalSpent = 0;
      let activeJobs = 0;
      let completedJobs = 0;
      
      for (const job of jobs) {
        if (job.status === 'completed' && job.finalPrice) {
          completedJobs++;
          totalSpent += job.finalPrice;
        } else if (job.status === 'open' || job.status === 'assigned' || job.assignedTaskerId) {
          activeJobs++;
        }
      }
      
      const stats = {
        totalJobs: jobs.length,
        activeJobs: activeJobs,
        completedJobs: completedJobs,
        totalSpent: totalSpent,
        averageRating: await dataStorage.getUserAverageRating(userId)
      };
      
      res.json(stats);
    } catch (error) {
      console.error("Error fetching job stats:", error);
      res.status(500).json({ error: "Failed to fetch job stats" });
    }
  });

  // Get jobs posted by current user
  app.get("/api/jobs/my-jobs", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      
      if (!userId || isNaN(userId)) {
        console.error("Invalid user ID in my-jobs request:", userId);
        return res.status(400).json({ error: "Invalid user ID" });
      }
      
      const jobs = await dataStorage.getJobsByUser(userId);
      res.json(jobs);
    } catch (error) {
      console.error("Error fetching user jobs:", error);
      res.status(500).json({ error: "Failed to fetch jobs" });
    }
  });

  app.get('/api/jobs/:id', async (req, res) => {
    try {
      const jobId = parseInt(req.params.id);
      if (isNaN(jobId)) {
        return res.status(400).json({ error: 'Invalid job ID' });
      }
      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }
      res.json(job);
    } catch (error) {
      console.error('Error fetching job:', error);
      res.status(500).json({ error: 'Failed to fetch job' });
    }
  });

  app.post('/api/jobs', jobPostLimiter, isAuthenticated, async (req: any, res) => {
    try {
      // Null-safety guard for user authentication
      if (!req.user?.id) {
        console.error('❌ Job creation failed: User not properly authenticated');
        return res.status(401).json({ error: 'Authentication required' });
      }
      
      const userId: number = req.user.id;
      
      console.log('📝 Job creation request received:', {
        body: req.body,
        user: userId
      });
      
      const jobData = insertJobSchema.parse(req.body);
      console.log('✅ Job data validated successfully:', jobData);
      
      // Ensure budget is in proper cent format (defensive programming)
      if (jobData.budget && jobData.budget < 1000 && jobData.budget > 0) {
        // If budget looks like it's in dollars (less than $10), convert to cents
        console.log(`⚠️ Suspicious budget detected: ${jobData.budget}, converting from dollars to cents`);
        jobData.budget = Math.round(jobData.budget * 100);
        console.log(`✅ Budget corrected to: ${jobData.budget} cents`);
      }
      
      const job = await dataStorage.createJob({
        ...jobData,
        userId: userId
      });
      console.log('✅ Job created successfully:', job.id);

      // Broadcast real-time notification to all taskers
      try {
        console.log(`🔔 Broadcasting new job notification for job ${job.id} to all users...`);
        await NotificationHelpers.newJobPosted(job, userId);
        console.log(`✅ Job notification broadcast completed for job ${job.id}`);
      } catch (notificationError) {
        console.error('❌ Error sending job notifications:', notificationError);
        // Don't fail the job creation if notifications fail
      }

      res.json(job);
    } catch (error: any) {
      if (error instanceof ZodError) {
        const validationError = fromZodError(error);
        console.error('❌ Job validation failed:', {
          error: validationError.message,
          details: error.errors,
          receivedData: req.body
        });
        return res.status(400).json({ error: validationError.message });
      }
      console.error('❌ Error creating job:', error);
      res.status(500).json({ error: 'Failed to create job' });
    }
  });

  // Proposal routes - viewing proposals should be public so job browsers can see offer counts
  app.get('/api/jobs/:jobId/proposals', async (req: any, res) => {
    try {
      const jobId = parseInt(req.params.jobId);
      const proposals = await dataStorage.getProposalsByJob(jobId);
      res.json(proposals);
    } catch (error) {
      console.error('Error fetching proposals:', error);
      res.status(500).json({ error: 'Failed to fetch proposals' });
    }
  });

  // Get proposals for poster's jobs - CRITICAL ENDPOINT
  app.get("/api/proposals/my-jobs", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      // Get all proposals for jobs posted by this user
      const proposalData = await db
        .select({
          id: proposals.id,
          jobId: proposals.jobId,
          userId: proposals.userId,
          proposedPrice: proposals.proposedPrice,
          message: proposals.message,
          timeline: proposals.timeline,
          status: proposals.status,
          createdAt: proposals.createdAt,
          jobTitle: jobs.title,
          jobBudget: jobs.budget,
          jobStatus: jobs.status,
          taskerName: sql<string>`CONCAT(${users.firstName}, ' ', ${users.lastName})`,
          taskerEmail: users.email,
          taskerAvatar: users.profileImage,
          taskerPhone: users.phone,
          taskerSuburb: users.suburb
        })
        .from(proposals)
        .innerJoin(jobs, eq(proposals.jobId, jobs.id))
        .innerJoin(users, eq(proposals.userId, users.id))
        .where(eq(jobs.userId, userId))
        .orderBy(desc(proposals.createdAt));

      res.json(proposalData);
    } catch (error) {
      console.error('Error fetching proposals for my jobs:', error);
      res.status(500).json({ error: 'Failed to fetch proposals' });
    }
  });

  // Job sharing endpoint - accessible to all users (authenticated and anonymous)
  app.post('/api/jobs/share', async (req: any, res) => {
    try {
      const { jobId, platform } = req.body;
      
      if (!jobId || !platform) {
        return res.status(400).json({ error: 'Job ID and platform are required' });
      }

      // Verify job exists
      const job = await dataStorage.getJob(parseInt(jobId));
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Generate unique share token
      const shareToken = crypto.randomBytes(32).toString('hex');
      
      // Create share record
      const shareData = {
        jobId: parseInt(jobId),
        sharerId: req.user?.id || null, // null for anonymous users
        shareToken,
        platform,
        clicks: 0,
        conversions: 0,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) // 30 days
      };

      await dataStorage.createJobShare(shareData);

      // Generate share URL
      const baseUrl = process.env.NODE_ENV === 'production' 
        ? `https://${req.get('host')}` 
        : `http://${req.get('host')}`;
      const shareUrl = `${baseUrl}/share?t=${shareToken}`;

      res.json({ shareUrl, shareToken });
    } catch (error) {
      console.error('Error creating job share:', error);
      res.status(500).json({ error: 'Failed to create share link' });
    }
  });

  // Handle shared job link access
  app.get('/api/jobs/shared/:token', async (req: any, res) => {
    try {
      const { token } = req.params;
      
      // Find share record and increment clicks
      const shareRecord = await dataStorage.getJobShareByToken(token);
      if (!shareRecord) {
        return res.status(404).json({ error: 'Invalid or expired share link' });
      }

      // Check if expired
      if (new Date() > new Date(shareRecord.expiresAt)) {
        return res.status(410).json({ error: 'Share link has expired' });
      }

      // Increment click count
      await dataStorage.incrementShareClicks(shareRecord.id);

      // Get job details
      const job = await dataStorage.getJob(shareRecord.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job no longer exists' });
      }

      // Get sharer info if available
      let sharerInfo = null;
      if (shareRecord.sharerId) {
        sharerInfo = await dataStorage.getUser(shareRecord.sharerId);
      }

      // Get poster info with null safety guard
      let posterInfo = null;
      if (job.userId) {
        posterInfo = await dataStorage.getUser(job.userId);
      }

      res.json({
        job: {
          id: job.id,
          title: job.title,
          description: job.description,
          category: job.category,
          location: job.location,
          budget: job.budget,
          timelineType: job.timelineType,
          timelineDate: job.timelineDate,
          timeOfDay: job.timeOfDay,
          createdAt: job.createdAt,
          images: job.images
        },
        poster: posterInfo ? {
          firstName: posterInfo.firstName,
          lastName: posterInfo.lastName,
          profileImage: posterInfo.profileImage,
          rating: posterInfo.rating || 0,
          totalJobs: posterInfo.totalJobs || 0
        } : null,
        shareRecord,
        sharerInfo: sharerInfo ? {
          id: sharerInfo.id,
          firstName: sharerInfo.firstName,
          lastName: sharerInfo.lastName
        } : null
      });
    } catch (error) {
      console.error('Error handling shared job link:', error);
      res.status(500).json({ error: 'Failed to load shared job' });
    }
  });

  // Handle job referral response (accept/reject)
  app.post('/api/jobs/referral-response', isAuthenticated, async (req: any, res) => {
    try {
      const { shareToken, response, rejectionReason } = req.body;
      const userId = req.user.id;

      if (!shareToken || !response) {
        return res.status(400).json({ error: 'Share token and response are required' });
      }

      if (!['accepted', 'rejected'].includes(response)) {
        return res.status(400).json({ error: 'Invalid response. Must be "accepted" or "rejected"' });
      }

      // Find share record
      const shareRecord = await dataStorage.getJobShareByToken(shareToken);
      if (!shareRecord) {
        return res.status(404).json({ error: 'Invalid share link' });
      }

      // Check if user already responded to this share
      const existingResponse = await dataStorage.getJobReferralResponse(shareRecord.id, userId);
      if (existingResponse) {
        return res.status(400).json({ error: 'You have already responded to this job share' });
      }

      // Get job details
      const job = await dataStorage.getJob(shareRecord.jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job no longer exists' });
      }

      let proposalId = null;

      if (response === 'accepted') {
        // Check if user already has a proposal for this job
        const existingProposal = await dataStorage.getUserProposalForJob(userId, shareRecord.jobId);
        if (existingProposal) {
          proposalId = existingProposal.id;
        } else {
          // Create a basic proposal (user can edit it later)
          const proposalData = {
            jobId: shareRecord.jobId,
            userId: userId,
            message: `I'm interested in this job that was shared with me. I'd like to discuss the details and provide a detailed proposal.`,
            proposedPrice: job.budget, // Start with job budget
            timeline: "To be discussed"
          };

          const proposal = await dataStorage.createProposal(proposalData);
          proposalId = proposal.id;

          // Notify job poster about the new proposal
          if (job.userId) {
            await dataStorage.createUnifiedNotification({
              id: `referral_proposal_${proposal.id}_${Date.now()}`,
              userId: job.userId,
              type: 'proposal_received',
              title: 'New Proposal from Referral',
              message: `Someone accepted your shared job "${job.title}" and submitted a proposal`,
              data: JSON.stringify({ 
                jobId: job.id, 
                proposalId: proposal.id,
                isReferral: true,
                shareToken 
              }),
              relatedId: proposal.id,
              relatedType: 'proposal',
              read: false,
              playAudio: true
            });

            // Send real-time notification
            const posterConnection = connectedUsers.get(job.userId);
            if (posterConnection && posterConnection.readyState === WebSocket.OPEN) {
              posterConnection.send(JSON.stringify({
                type: 'notification',
                data: {
                  title: 'New Proposal from Referral',
                  message: `Someone accepted your shared job "${job.title}" and submitted a proposal`,
                  jobId: job.id,
                  proposalId: proposal.id
                }
              }));
            }
          }
        }
      }

      // Create referral response record
      const referralResponseData = {
        shareId: shareRecord.id,
        jobId: shareRecord.jobId,
        recipientId: userId,
        sharerId: shareRecord.sharerId,
        response,
        rejectionReason: response === 'rejected' ? rejectionReason : null,
        proposalId
      };

      await dataStorage.createJobReferralResponse(referralResponseData);

      // If rejected, notify the sharer
      if (response === 'rejected' && shareRecord.sharerId) {
        const recipient = await dataStorage.getUser(userId);
        const sharerName = recipient ? `${recipient.firstName} ${recipient.lastName}` : 'Someone';
        
        await dataStorage.createUnifiedNotification({
          id: `referral_rejected_${shareRecord.id}_${Date.now()}`,
          userId: shareRecord.sharerId,
          type: 'referral_rejected',
          title: 'Job Share Declined',
          message: `${sharerName} declined the job you shared: "${job.title}". Reason: ${rejectionReason || 'No reason provided'}`,
          data: JSON.stringify({ 
            jobId: job.id, 
            shareToken,
            rejectionReason 
          }),
          relatedId: job.id,
          relatedType: 'job',
          read: false,
          playAudio: true
        });

        // Send real-time notification to sharer
        const sharerConnection = connectedUsers.get(shareRecord.sharerId);
        if (sharerConnection && sharerConnection.readyState === WebSocket.OPEN) {
          sharerConnection.send(JSON.stringify({
            type: 'notification',
            data: {
              title: 'Job Share Declined',
              message: `${sharerName} declined the job you shared`,
              jobId: job.id,
              rejectionReason
            }
          }));
        }
      }

      // Increment conversion count if accepted
      if (response === 'accepted') {
        await dataStorage.incrementShareConversions(shareRecord.id);
      }

      res.json({ 
        success: true, 
        message: response === 'accepted' ? 'Job accepted successfully!' : 'Response recorded',
        proposalId 
      });
    } catch (error) {
      console.error('Error handling referral response:', error);
      res.status(500).json({ error: 'Failed to process referral response' });
    }
  });

  // Create proposal for specific job
  app.post('/api/jobs/:jobId/proposals', isAuthenticated, async (req: any, res) => {
    try {
      const jobId = parseInt(req.params.jobId);
      const userId = req.user?.id;
      
      if (isNaN(jobId)) {
        return res.status(400).json({ error: 'Invalid job ID' });
      }

      const proposalData = insertProposalSchema.parse({
        ...req.body,
        jobId,
        userId
      });

      // Check if the job exists and prevent self-proposals
      const jobData = await dataStorage.getJob(jobId);
      if (!jobData) {
        return res.status(404).json({ error: "Job not found" });
      }
      
      // Prevent users from submitting proposals to their own jobs
      if (jobData.userId === userId) {
        return res.status(403).json({ 
          error: "You cannot submit a proposal to your own job posting." 
        });
      }
      
      // Check for existing proposal from this user
      const existingProposals = await dataStorage.getProposalsByJob(jobId);
      const userHasProposal = existingProposals.find(p => p.userId === userId);
      if (userHasProposal) {
        return res.status(409).json({ 
          error: "You have already submitted a proposal for this job" 
        });
      }

      // PROGRESSIVE SETUP: Allow proposal submission but track Stripe setup status
      // Proposals can be submitted immediately, but require setup before acceptance
      let setupStatus = 'requires_setup';
      try {
        const user = await dataStorage.getUser(userId);
        
        // Check Stripe Connect setup status
        const hasStripeSetup = user?.stripeConnectAccountId && user?.stripeConnectChargesEnabled;
        
        if (hasStripeSetup) {
          setupStatus = 'complete';
          console.log(`✅ User ${userId} has complete Stripe Connect setup`);
        } else {
          setupStatus = 'requires_setup';
          console.log(`⚠️ User ${userId} needs Stripe Connect setup - proposal allowed but acceptance blocked`);
        }
      } catch (stripeCheckError) {
        console.error('Error checking Stripe Connect status:', stripeCheckError);
        setupStatus = 'requires_setup'; // Default to requiring setup on error
      }

      // Add setup status to proposal data
      proposalData.setupStatus = setupStatus;

      const proposal = await dataStorage.createProposal(proposalData);
      
      // Send notification to poster about setup status
      if (setupStatus === 'requires_setup') {
        try {
          const tasker = await dataStorage.getUser(proposal.userId);
          const taskerName = tasker ? `${tasker.firstName} ${tasker.lastName}` : 'Unknown User';
          
          // Notify poster that tasker needs setup before proposal can be accepted (with null safety)
          if (jobData.userId) {
            await broadcastNotification(jobData.userId, {
            userId: jobData.userId,
            type: 'proposal_received_setup_required',
            title: 'New Proposal Received',
            message: `${taskerName} submitted a proposal for "${jobData.title}". They need to complete payment setup before this proposal can be accepted.`,
            jobId: jobData.id,
            proposalId: proposal.id,
            taskerId: proposal.userId,
            taskerName: taskerName,
            requiresSetup: true,
            metadata: JSON.stringify({
              jobTitle: jobData.title,
              proposalAmount: proposal.proposedPrice,
              setupRequired: true
            })
          });
          }
        } catch (notificationError) {
          console.error('Error sending setup notification:', notificationError);
        }
      }
      
      // Send real-time notification to job poster
      try {
        const tasker = await dataStorage.getUser(proposal.userId);
        const taskerName = tasker ? `${tasker.firstName} ${tasker.lastName}` : 'Unknown User';
        await NotificationHelpers.proposalSubmitted(proposal, jobData, taskerName);
      } catch (notificationError) {
        console.error('Error sending proposal notification:', notificationError);
      }

      res.json(proposal);
    } catch (error: any) {
      console.error("Error creating proposal:", error);
      if (error instanceof ZodError) {
        const validationError = fromZodError(error);
        return res.status(400).json({ error: validationError.message });
      }
      res.status(500).json({ error: "Failed to create proposal" });
    }
  });

  // Get current user's proposals (for tasker dashboard)
  app.get('/api/proposals/my-proposals', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(400).json({ error: 'User ID required' });
      }
      
      const proposals = await dataStorage.getProposalsByUser(userId);
      
      // Fetch job titles for each proposal
      const proposalsWithJobTitles = await Promise.all(
        proposals.map(async (proposal) => {
          const job = await dataStorage.getJob(proposal.jobId);
          return {
            ...proposal,
            jobTitle: job?.title || null
          };
        })
      );
      
      res.json(proposalsWithJobTitles);
    } catch (error) {
      console.error('Error fetching user proposals:', error);
      res.status(500).json({ error: 'Failed to fetch proposals' });
    }
  });





  // Review routes


  // Category routes
  app.get('/api/categories', async (req, res) => {
    try {
      const categories = await dataStorage.getCategories();
      res.json(categories);
    } catch (error) {
      console.error('Error fetching categories:', error);
      res.status(500).json({ error: 'Failed to fetch categories' });
    }
  });

  // WORKAROUND: Firebase signup as GET to test if endpoint logic works
  app.get('/api/firebase-signup-get-test', async (req, res) => {
    console.log('🔥 [FIREBASE GET TEST] Firebase signup logic test via GET method');
    console.log('📝 [FIREBASE GET TEST] Query params:', Object.keys(req.query));
    res.json({ 
      success: true, 
      message: 'Firebase signup endpoint logic is working!',
      method: 'GET',
      location: 'categories section' 
    });
  });

  // WORKAROUND: Firebase signup as POST in working section
  app.post('/api/firebase-signup-workaround', async (req, res) => {
    console.log('🔥 [FIREBASE WORKAROUND] Processing Firebase signup in working section...');
    console.log('📝 [FIREBASE WORKAROUND] Request body keys:', Object.keys(req.body));
    
    try {
      // Validate required Firebase UID
      if (!req.body.firebaseUid) {
        return res.status(400).json({ 
          error: 'Firebase UID is required. Please ensure Firebase authentication completed successfully.' 
        });
      }

      // Check if Firebase UID already exists
      const existingUser = await dataStorage.getUserByFirebaseUid(req.body.firebaseUid);
      if (existingUser) {
        return res.status(409).json({ 
          error: 'An account with this Firebase UID already exists.' 
        });
      }

      // Preprocess the request data to ensure required fields
      const preprocessedData = {
        ...req.body,
        id: 0, // Will be set by database
        profileComplete: false,
        verified: false, // Users must verify email to earn verified badge
        password: 'Firebase@Auth123!', // Valid 12+ char password for Firebase users
        suburb: req.body.location || req.body.suburb || 'Unknown', // Map location to suburb with fallback
        accountType: req.body.accountType || 'poster', // Default account type
        userType: req.body.accountType === 'business' ? 'poster' : 'poster', // Default to poster
        createdAt: new Date(),
        updatedAt: new Date(),
        firebaseUid: req.body.firebaseUid
      };

      // Validate the preprocessed data
      const signupData = insertUserSchema.parse(preprocessedData);

      console.log('✅ [FIREBASE WORKAROUND] User data validated successfully');
      console.log('🔗 [FIREBASE WORKAROUND] Firebase UID:', req.body.firebaseUid.substring(0, 8) + '...');

      // Create user in our database with Firebase UID link
      const dbUser = await dataStorage.createUser({
        ...signupData,
        verified: false // Users must verify email to earn verified badge
      });

      console.log('✅ [FIREBASE WORKAROUND] Database user created:', dbUser.id);

      // Handle guest job posting if jobData is present
      let jobCreated = null;
      if (req.body.jobData) {
        console.log('📋 [GUEST POSTING] Job data detected, creating job post...');
        try {
          const jobData = req.body.jobData;
          
          // Auto-populate missing required fields from user signup data
          const enrichedJobData = {
            ...jobData,
            contactName: jobData.contactName || `${req.body.firstName} ${req.body.lastName}`.trim(),
            contactPhone: jobData.contactPhone || req.body.phone,
            contactEmail: jobData.contactEmail || req.body.email,
            budget: Math.max(jobData.budget || 100, 100) // Minimum $1.00 budget
          };

          console.log('🔧 [GUEST POSTING] Creating job with enriched data:', {
            title: enrichedJobData.title,
            category: enrichedJobData.category,
            budget: enrichedJobData.budget
          });

          // Create the job
          jobCreated = await dataStorage.createJob({
            ...enrichedJobData,
            userId: dbUser.id,
            status: 'active'
          });

          console.log('✅ [GUEST POSTING] Job created successfully:', jobCreated.id);
        } catch (jobError) {
          console.error('❌ [GUEST POSTING] Job creation failed:', jobError);
          // Don't fail the entire signup, just log the error
        }
      }

      return res.json({
        success: true,
        user: dbUser,
        job: jobCreated,
        authenticationStatus: 'completed',
        message: jobCreated ? 
          "Account created and job posted successfully!" : 
          "Firebase authentication successful!"
      });

    } catch (error) {
      console.error('❌ [FIREBASE WORKAROUND] Signup failed:', error);
      
      if (error instanceof ZodError) {
        return res.status(400).json({
          error: "Validation failed",
          details: fromZodError(error).details
        });
      }

      return res.status(500).json({
        error: "Signup failed",
        message: error instanceof Error ? error.message : "Unknown error occurred"
      });
    }
  });

  // Australia Post suburb search API
  app.get("/api/suburbs/search", async (req, res) => {
    const query = req.query.q as string;
    
    if (!query || query.trim().length < 2) {
      return res.json({ localities: [] });
    }

    console.log(`🔍 Suburb search request: "${query}"`);
    
    try {
      const apiKey = "f0430aab-82f4-4048-a72c-2d1b1a69c200";
      const apiUrl = `https://digitalapi.auspost.com.au/postcode/search.json?q=${encodeURIComponent(query.trim())}&state=&exclude_post_box_flag=true`;
      
      const response = await fetch(apiUrl, {
        headers: {
          'AUTH-KEY': apiKey,
          'Accept': 'application/json',
        }
      });

      if (!response.ok) {
        console.error('❌ Australia Post API error:', response.status);
        return res.json({ localities: [] });
      }

      const rawData = await response.json();
      
      if (!rawData.localities || !rawData.localities.locality) {
        return res.json({ localities: [] });
      }

      let localities = Array.isArray(rawData.localities.locality) 
        ? rawData.localities.locality 
        : [rawData.localities.locality];

      localities = localities
        .map((item: any) => ({
          name: item.name,
          state: item.state,
          postcode: item.postcode,
          category: item.category || 'Delivery Area'
        }))
        .filter((item: any) => 
          item.name && 
          item.name.toLowerCase().includes(query.toLowerCase()) &&
          item.category !== 'Post Office Boxes'
        )
        .slice(0, 10);

      res.json({ localities });
    } catch (error) {
      console.error('Error fetching suburbs:', error);
      res.json({ localities: [] });
    }
  });

  // Job Comments (Public Q&A) Routes
  app.get('/api/jobs/:id/comments', async (req, res) => {
    try {
      const jobId = parseInt(req.params.id);
      const comments = await dataStorage.getJobComments(jobId);
      res.json(comments);
    } catch (error) {
      console.error('Error fetching job comments:', error);
      res.status(500).json({ error: 'Failed to fetch comments' });
    }
  });

  app.post('/api/jobs/:id/comments', isAuthenticated, upload.array('attachments', 5), async (req: any, res) => {
    try {
      const jobId = parseInt(req.params.id);
      const userId = req.user?.id;
      const content = req.body.content;
      const parentId = req.body.parentId ? parseInt(req.body.parentId) : null;
      const files = req.files as Express.Multer.File[];

      console.log('Comment submission data:', { content, parentId, filesCount: files?.length || 0 });

      // Validate required fields
      if (!content || content.trim() === '') {
        return res.status(400).json({ error: 'Comment content is required' });
      }

      // Check if user is the job poster (only they can attach images)
      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      const isJobPoster = job.userId === userId;
      const attachments = files && isJobPoster ? files.map(file => file.filename) : [];
      
      const commentData = {
        jobId,
        userId,
        content: content.trim(),
        attachments,
        parentId
      };

      const comment = await dataStorage.createJobComment({
        jobId: commentData.jobId,
        userId: commentData.userId || 0,
        content: commentData.content,
        attachments: commentData.attachments,
        parentId: commentData.parentId
      });
      
      // Get user data for broadcast
      const userData = await dataStorage.getUser(userId || 0);
      if (!userData || !userData.id) {
        return res.status(401).json({ error: 'User not found' });
      }
      
      // Broadcast real-time comment update to all users viewing this job
      const commentWithUser = {
        ...comment,
        user: {
          firstName: userData?.firstName || 'Unknown',
          lastName: userData?.lastName || 'User',
          profileImage: userData?.profileImage || null
        }
      };
      
      console.log(`📡 Broadcasting comment update for job ${jobId}`);
      connectedUsers.forEach((connection, userId) => {
        if (connection.readyState === WebSocket.OPEN) {
          connection.send(JSON.stringify({
            type: 'job_comment_added',
            data: {
              jobId: jobId,
              comment: commentWithUser
            }
          }));
        }
      });
      
      res.json(comment);
    } catch (error) {
      console.error('Error creating comment:', error);
      res.status(500).json({ error: 'Failed to create comment' });
    }
  });

  // Enhanced Proposal Routes with Notifications
  app.post('/api/proposals', isAuthenticated, async (req, res) => {
    try {
      const userId = req.user?.id;
      
      // Null safety guard for user ID
      if (!userId) {
        console.log('Null safety guard triggered: proposals endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }
      
      // CRITICAL: Check if this is the user's first proposal and if Stripe Connect setup is required
      const userProposals = await dataStorage.getProposalsByUser(userId);
      const isFirstProposal = userProposals.length === 0;

      if (isFirstProposal) {
        // ENHANCED VALIDATION: Check if user has completed Stripe Connect setup
        // This fix addresses the database synchronization issue where Stripe setup completion
        // is recorded in stripeAccounts table but not always in users table consistently
        try {
          const user = await dataStorage.getUser(userId);
          
          // PRIMARY CHECK: Look for Stripe account in stripeAccounts table (most reliable)
          const stripeAccountRecord = await db.select()
            .from(stripeAccounts)
            .where(eq(stripeAccounts.userId, userId))
            .limit(1);
          
          // SECONDARY CHECK: Fall back to users table for compatibility
          const stripeAccountId = stripeAccountRecord[0]?.stripeAccountId || user?.stripeConnectAccountId;
          
          console.log(`🔍 Enhanced Stripe validation for user ${userId}:`, {
            stripeAccountsRecord: !!stripeAccountRecord[0],
            userStripeAccountId: !!user?.stripeConnectAccountId,
            combinedAccountId: !!stripeAccountId,
            accountFromTable: stripeAccountRecord[0] ? 'stripeAccounts' : 'users'
          });
          
          if (!stripeAccountId) {
            console.log(`🚫 No Stripe Connect account found for user ${userId} in either table - blocking proposal`);
            return res.status(400).json({ 
              error: "STRIPE_SETUP_REQUIRED",
              message: "Please complete your payment setup before submitting your first proposal. You can set this up in your Payments tab.",
              requiresStripeSetup: true
            });
          }

          // LIVE STRIPE API VERIFICATION: Check actual account status (most reliable)
          try {
            console.log(`🔍 Verifying Stripe Connect account via API for user ${userId}: ${stripeAccountId}`);
            
            const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
            const account = await stripe.accounts.retrieve(stripeAccountId);
            
            console.log(`📊 Live Stripe account status for user ${userId}:`, {
              accountId: stripeAccountId,
              chargesEnabled: account.charges_enabled,
              detailsSubmitted: account.details_submitted,
              payoutsEnabled: account.payouts_enabled,
              accountStatus: account.charges_enabled ? 'active' : 'pending'
            });
            
            // Account must have charges enabled to receive payments
            const canReceivePayments = account.charges_enabled;
            
            if (!canReceivePayments) {
              console.log(`🚫 Stripe Connect not fully setup for user ${userId} - charges not enabled`);
              
              return res.status(400).json({ 
                error: "STRIPE_SETUP_REQUIRED",
                message: "Please complete your payment setup before submitting your first proposal. You can set this up in your Payments tab.",
                requiresStripeSetup: true
              });
            }
            
            // DATABASE SYNCHRONIZATION: Update both tables to ensure consistency
            console.log(`🔄 Synchronizing database records for user ${userId} with live Stripe status`);
            
            // Update stripeAccounts table
            if (stripeAccountRecord.length > 0) {
              await db.update(stripeAccounts)
                .set({
                  chargesEnabled: account.charges_enabled,
                  payoutsEnabled: account.payouts_enabled,
                  onboardingComplete: account.details_submitted,
                  accountStatus: account.charges_enabled ? 'active' : 'pending',
                  updatedAt: new Date()
                })
                .where(eq(stripeAccounts.userId, userId));
              
              console.log(`✅ stripeAccounts table updated for user ${userId}`);
            }
            
            // Update users table to ensure consistency
            await db.update(users)
              .set({
                stripeConnectAccountId: stripeAccountId,
                stripeConnectAccountStatus: account.charges_enabled ? 'active' : 'pending',
                stripeConnectOnboardingComplete: account.details_submitted,
                stripeConnectChargesEnabled: account.charges_enabled,
                stripeConnectPayoutsEnabled: account.payouts_enabled
              })
              .where(eq(users.id, userId));
            
            console.log(`✅ users table synchronized for user ${userId}`);
            console.log(`✅ Enhanced Stripe Connect validation PASSED for user ${userId} - charges enabled: ${account.charges_enabled}`);
            
          } catch (stripeApiError) {
            console.error('❌ Stripe API unavailable during validation:', stripeApiError.message);
            console.log('🔄 Falling back to enhanced database validation...');
            
            // ENHANCED FALLBACK: Check both tables for validation data
            const stripeAccountData = stripeAccountRecord[0];
            const userStripeData = user;
            
            // Use stripeAccounts table data if available, otherwise fall back to users table
            const hasValidStatus = stripeAccountData?.chargesEnabled || 
                                 stripeAccountData?.accountStatus === 'active' ||
                                 userStripeData?.stripeConnectAccountStatus === 'active' || 
                                 userStripeData?.stripeConnectChargesEnabled;
                                 
            const hasCompleteOnboarding = stripeAccountData?.onboardingComplete || 
                                        userStripeData?.stripeConnectOnboardingComplete;
            
            console.log(`📊 Enhanced database fallback for user ${userId}:`, {
              hasValidStatus,
              hasCompleteOnboarding,
              stripeAccountsChargesEnabled: stripeAccountData?.chargesEnabled,
              stripeAccountsStatus: stripeAccountData?.accountStatus,
              usersAccountStatus: userStripeData?.stripeConnectAccountStatus,
              usersChargesEnabled: userStripeData?.stripeConnectChargesEnabled,
              dataSource: stripeAccountData ? 'stripeAccounts + users' : 'users only'
            });
            
            if (!hasValidStatus && !hasCompleteOnboarding) {
              console.log(`🚫 Enhanced fallback validation failed for user ${userId} - no valid Stripe setup found in either table`);
              return res.status(400).json({ 
                error: "STRIPE_SETUP_REQUIRED",
                message: "Please complete your payment setup before submitting your first proposal. You can set this up in your Payments tab.",
                requiresStripeSetup: true
              });
            }
            
            console.log(`✅ Enhanced fallback validation passed for user ${userId} - using database records as Stripe API unavailable`);
          }
          
        } catch (stripeCheckError) {
          console.error('Error checking Stripe Connect status in /api/proposals:', stripeCheckError);
          // Continue with proposal creation if Stripe check fails (for system resilience)
        }
      }
      const proposalData = insertProposalSchema.parse({
        ...req.body,
        userId
      });

      // Check if the job exists and prevent self-proposals
      const jobData = await dataStorage.getJob(proposalData.jobId);
      if (!jobData) {
        return res.status(404).json({ error: "Job not found" });
      }
      
      // Prevent users from submitting proposals to their own jobs regardless of current role
      if (jobData.userId === userId) {
        console.log(`🚫 User ${userId} attempted to submit proposal to their own job ${proposalData.jobId}`);
        return res.status(403).json({ 
          error: "You cannot submit a proposal to your own job posting. Users can be both taskers and posters, but cannot propose on jobs they have posted themselves." 
        });
      }
      
      // Check for existing proposal from this user
      const existingProposals = await dataStorage.getProposalsByJob(proposalData.jobId);
      const userHasProposal = existingProposals.find(p => p.userId === userId);
      if (userHasProposal) {
        return res.status(409).json({ 
          error: "You have already submitted a proposal for this job" 
        });
      }



      const proposal = await dataStorage.createProposal(proposalData);
      
      // Send comprehensive notifications to job poster
      if (jobData) {
        const taskerUser = await dataStorage.getUser(userId);
        const taskerName = taskerUser ? `${taskerUser.firstName} ${taskerUser.lastName}`.trim() : 'A tasker';
        
        // Null safety guard for jobData.userId
        if (!jobData.userId) {
          console.log('Null safety guard triggered: jobData.userId is null in proposal notifications');
          return res.status(400).json({ error: 'Invalid job poster information' });
        }
        
        console.log(`📝 Creating proposal submission notifications for poster ${jobData.userId}`);
        
        // Create unified notification for job poster
        const notificationId = `proposal_received_${proposal.id}_${jobData.userId}_${Date.now()}`;
        await dataStorage.createUnifiedNotification({
          id: notificationId,
          userId: jobData.userId,
          type: 'proposal_received',
          title: 'New Proposal Received',
          message: `${taskerName} submitted a proposal for "${jobData.title}" at $${(proposalData.proposedPrice / 100).toFixed(2)}`,
          actionUrl: `/job/${jobData.id}`,
          senderId: userId,
          senderName: taskerName,
          senderAvatar: taskerUser?.avatar || null,
          messagePreview: null,
          jobId: jobData.id,
          jobTitle: jobData.title,
          proposalId: proposal.id,
          taskerName: taskerName,
          taskerAvatar: taskerUser?.avatar || null,
          amount: proposalData.proposedPrice,
          paymentType: null,
          completedBy: null,
          metadata: JSON.stringify({
            category: jobData.category,
            location: jobData.location,
            proposedPrice: proposalData.proposedPrice,
            timeline: proposalData.timeline
          }),
          createdAt: new Date(),
          read: false,
          deleted: false,
          pushSent: false
        });

        // Send real-time WebSocket notification
        broadcastToUser(jobData.userId, {
          type: 'proposal_received',
          proposalId: proposal.id,
          jobId: jobData.id,
          jobTitle: jobData.title,
          taskerName: taskerName,
          amount: proposalData.proposedPrice,
          message: `New proposal received for "${jobData.title}"`
        });

        // Send SMS notification to poster
        if (jobData.contactPhone) {
          try {
            const { smsService } = await import('./services/sms-service');
            await smsService.sendSMS(
              jobData.contactPhone,
              `📥 NEW PROPOSAL: ${taskerName} submitted a proposal for "${jobData.title}" at $${(proposalData.proposedPrice / 100).toFixed(2)}. View details: https://mijobs.com.au/job/${jobData.id}`
            );
            console.log(`📱 SMS sent to poster: ${jobData.contactPhone}`);
          } catch (smsError) {
            console.error('Failed to send SMS to poster:', smsError);
          }
        }

        // Send push notification to poster
        try {
          const { pushNotificationService } = await import('./push-notifications');
          await pushNotificationService.sendNotification(jobData.userId, {
            title: 'New Proposal Received',
            body: `${taskerName} submitted a proposal for "${jobData.title}"`,
            data: {
              type: 'proposal_received',
              jobId: jobData.id.toString(),
              proposalId: proposal.id.toString(),
              actionUrl: `/job/${jobData.id}`
            }
          });
          console.log(`🔔 Push notification sent to poster ${jobData.userId}`);
        } catch (pushError) {
          console.error('Failed to send push notification to poster:', pushError);
        }
      }

      res.json(proposal);
    } catch (error: any) {
      console.error("Error creating proposal:", error);
      if (error instanceof ZodError) {
        const validationError = fromZodError(error);
        return res.status(400).json({ error: validationError.message });
      }
      res.status(500).json({ error: "Failed to create proposal" });
    }
  });

  // Create Payment Intent endpoint with OPTIMIZED performance for all proposals
  // Performance Fix (Aug 19, 2025): Reduced 20+ second delays to 2-3 seconds via parallel processing
  app.post('/api/create-payment-intent', async (req: any, res) => {
    try {
      const { amount, proposalId } = req.body;
      
      console.log(`💳 OPTIMIZED Payment Processing - Universal Fix Applied`);
      console.log(`   Authentication check: ${req.isAuthenticated()}`);
      console.log(`   Session user: ${req.user?.id || 'none'}`);
      console.log(`   Amount: $${(amount / 100).toFixed(2)} AUD (${amount} cents)`);
      console.log(`   Proposal: ${proposalId}`);

      // Authentication is required for real payments
      if (!req.isAuthenticated() || !req.user) {
        console.log(`❌ Authentication required for real Stripe Connect payments`);
        return res.status(401).json({ error: 'Authentication required for payment processing' });
      }

      const userId = req.user?.id || 0;
      console.log(`✅ User authenticated for real payment: ${userId}`);

      // Verify proposal exists
      const proposal = await dataStorage.getProposal(proposalId);
      if (!proposal) {
        console.error(`❌ Proposal ${proposalId} not found`);
        return res.status(404).json({ error: 'Proposal not found' });
      }

      const job = await dataStorage.getJob(proposal.jobId);
      if (!job) {
        console.error(`❌ Job for proposal ${proposalId} not found`);
        return res.status(404).json({ error: 'Job not found' });
      }

      // Verify user is the job poster
      if (job.userId !== userId) {
        console.error(`❌ User ${userId} not authorized for job ${job.id}`);
        return res.status(403).json({ error: 'Not authorized to pay for this job' });
      }

      // Get tasker's Stripe Connect account
      const taskerConnectAccount = await db.select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.userId, proposal.userId))
        .limit(1);

      // Fast payment validation first
      const totalAmount = Math.round(amount);
      const STRIPE_MIN_AMOUNT = 50; // 50 cents minimum
      const STRIPE_MAX_AMOUNT = 48899899; // $488,998.99 maximum in cents
      
      if (totalAmount < STRIPE_MIN_AMOUNT) {
        return res.status(400).json({ 
          error: `Payment amount must be at least $0.50 AUD`
        });
      }
      
      if (totalAmount > STRIPE_MAX_AMOUNT) {
        return res.status(400).json({ 
          error: `Payment amount cannot exceed $488,998.99 AUD due to payment processor limits`
        });
      }
      
      // CRITICAL PERFORMANCE OPTIMIZATION - DO NOT MODIFY
      // This parallel execution pattern MUST be maintained to prevent 20+ second delays
      // Applies to ALL proposals (past, current, future) universally
      const [
        { WalletService }, 
        { TierService },
        tasker
      ] = await Promise.all([
        import("./services/WalletService"),
        import("./services/TierService"),
        dataStorage.getUser(proposal.userId)
      ]);
      
      // CRITICAL: These operations MUST remain parallel - sequential execution causes 15-20s delays
      const [walletResult, commissionRate] = await Promise.all([
        WalletService.applyWalletCredits(userId, totalAmount, job.id),
        TierService.getCommissionRate(proposal.userId)
      ]);
      
      const finalChargeAmount = walletResult.remainingAmount;
      const currentTier = tasker?.currentTier || 'bronze';
      
      console.log(`💰 Fast Payment Processing (Universal Optimization):`);
      console.log(`   Original: $${(totalAmount / 100).toFixed(2)}, Wallet: $${(walletResult.appliedAmount / 100).toFixed(2)}, Charge: $${(finalChargeAmount / 100).toFixed(2)}`);
      console.log(`   ⚡ Parallel execution completed in ~2-3 seconds vs previous 20+ seconds`);
      
      // If wallet covers the full amount, skip Stripe entirely
      if (finalChargeAmount === 0) {
        return res.json({
          fullyCoveredByWallet: true,
          walletApplied: walletResult.appliedAmount,
          clientSecret: null,
          paymentIntentId: null,
          amount: 0,
          currency: 'aud'
        });
      }
      
      // Final validation on charge amount
      if (finalChargeAmount < STRIPE_MIN_AMOUNT) {
        return res.status(400).json({ 
          error: `Remaining payment amount after wallet application must be at least $0.50 AUD`
        });
      }
      
      const platformFee = Math.round(totalAmount * commissionRate);
      const taskerEarnings = totalAmount - platformFee;

      console.log(`💰 Payment breakdown:`);
      console.log(`   Total: $${(totalAmount / 100).toFixed(2)} AUD`);
      console.log(`   Tasker Tier: ${currentTier.toUpperCase()}`);
      console.log(`   Platform Fee (${(commissionRate * 100).toFixed(0)}%): $${(platformFee / 100).toFixed(2)} AUD`);
      console.log(`   Tasker Earnings: $${(taskerEarnings / 100).toFixed(2)} AUD`);

      let paymentIntent;

      if (taskerConnectAccount.length > 0 && taskerConnectAccount[0].chargesEnabled) {
        // Use Stripe Connect for automatic payment splitting
        console.log(`🔗 Creating Connect payment with automatic transfer`);
        console.log(`   Tasker Connect Account: ${taskerConnectAccount[0].stripeAccountId}`);
        
        paymentIntent = await stripe.paymentIntents.create({
          amount: finalChargeAmount,
          currency: 'aud',
          capture_method: 'manual', // Hold funds until manual capture for better reliability
          application_fee_amount: Math.round(finalChargeAmount * commissionRate),
          transfer_data: {
            destination: taskerConnectAccount[0].stripeAccountId,
          },
          automatic_payment_methods: {
            enabled: true,
          },
          description: `MiJobs Connect Payment - ${job.title}`,
          statement_descriptor_suffix: 'MIJOBS',
          metadata: {
            userId: userId.toString(),
            proposalId: proposalId.toString(),
            jobId: job.id.toString(),
            taskerId: proposal.userId.toString(),
            jobTitle: job.title,
            platform: 'mijobs-connect',
            paymentType: 'job_payment_connect',
            platformFee: platformFee.toString(),
            taskerEarnings: taskerEarnings.toString(),
            connectAccountId: taskerConnectAccount[0].stripeAccountId
          }
        });
        
        console.log(`✅ Connect Payment Intent created with automatic transfer`);
      } else {
        // Create regular payment intent (manual transfer later)
        console.log(`💳 Creating regular payment intent (manual transfer required)`);
        console.log(`   Tasker Connect status: ${taskerConnectAccount.length > 0 ? 'Account exists but not enabled' : 'No Connect account'}`);
        
        paymentIntent = await stripe.paymentIntents.create({
          amount: finalChargeAmount,
          currency: 'aud',
          capture_method: 'manual', // Hold funds until manual capture for better reliability
          automatic_payment_methods: {
            enabled: true,
          },
          description: `MiJobs Payment - ${job.title}`,
          statement_descriptor_suffix: 'MIJOBS',
          metadata: {
            userId: userId.toString(),
            proposalId: proposalId.toString(),
            jobId: job.id.toString(),
            taskerId: proposal.userId.toString(),
            jobTitle: job.title,
            platform: 'mijobs-manual',
            paymentType: 'job_payment_manual',
            platformFee: platformFee.toString(),
            taskerEarnings: taskerEarnings.toString(),
            requiresManualTransfer: 'true'
          }
        });
        
        console.log(`✅ Regular Payment Intent created (manual transfer required)`);
      }

      console.log(`✅ Payment Intent created successfully`);
      console.log(`   Intent ID: ${paymentIntent.id}`);
      console.log(`   Status: ${paymentIntent.status}`);
      console.log(`   Amount: $${(paymentIntent.amount / 100).toFixed(2)} AUD`);
      console.log(`   Test Mode: ${paymentIntent.livemode ? 'NO' : 'YES'}`);

      res.json({
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        amount: paymentIntent.amount,
        currency: paymentIntent.currency,
        testMode: !paymentIntent.livemode,
        walletApplied: walletResult.appliedAmount,
        originalAmount: totalAmount,
        finalChargeAmount: finalChargeAmount
      });
    } catch (error: any) {
      console.error('❌ Error creating payment intent:', error);
      console.error('   Error details:', {
        message: error.message,
        type: error.type,
        code: error.code
      });
      res.status(500).json({ 
        error: error.message || 'Failed to create payment intent'
      });
    }
  });

  // Accept/Reject Proposal Routes with Payment Processing
  app.patch('/api/proposals/:id/accept', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.id);
      const userId = req.user?.id;
      const { paymentMethodId } = req.body;

      // Temporarily allow null payment method for testing
      // if (!paymentMethodId) {
      //   return res.status(400).json({ error: 'Payment method is required' });
      // }

      const proposal = await dataStorage.getProposal(proposalId);
      if (!proposal) {
        return res.status(404).json({ error: 'Proposal not found' });
      }

      // Verify the user owns the job
      const job = await dataStorage.getJob(proposal.jobId);
      if (!job || job.userId !== userId) {
        return res.status(403).json({ error: 'Not authorized to accept this proposal' });
      }

      // Get tasker details
      const tasker = await dataStorage.getUser(proposal.userId);
      if (!tasker) {
        return res.status(404).json({ error: 'Tasker not found' });
      }

      // PROGRESSIVE SETUP: Check if tasker has completed Stripe Connect setup
      const hasStripeSetup = tasker.stripeConnectAccountId && tasker.stripeConnectChargesEnabled;
      
      if (!hasStripeSetup) {
        console.log(`⚠️ Tasker ${tasker.id} needs Stripe Connect setup - payment will be held in escrow until setup complete`);
        
        // Send notification to tasker about setup requirement (non-blocking)
        try {
          await broadcastNotification(tasker.id, {
            userId: tasker.id,
            type: 'proposal_accepted_setup_required',
            title: 'Proposal Accepted - Setup Required',
            message: `Great news! Your proposal for "${job.title}" has been accepted. Complete your payment setup to receive your earnings.`,
            jobId: job.id,
            proposalId: proposal.id,
            requiresAction: true,
            actionUrl: '/dashboard?tab=payments',
            metadata: JSON.stringify({
              jobTitle: job.title,
              proposalAmount: proposal.proposedPrice,
              posterName: `${req.user?.firstName} ${req.user?.lastName}`,
              setupRequired: true
            })
          });
        } catch (notificationError) {
          console.error('Error sending setup notification to tasker:', notificationError);
        }
        
        // Continue with payment processing - Progressive Setup allows payment to be held in escrow
        console.log(`💰 Progressive Setup: Payment will be processed and held in escrow for tasker ${tasker.id}`);
      }

      // Calculate platform fee based on tasker's tier
      const proposalAmount = proposal.proposedPrice;
      
      // Get tasker's tier-based commission rate
      const { TierService } = await import("./services/TierService");
      const commissionRate = await TierService.getCommissionRate(proposal.userId);
      
      const platformFee = Math.round(proposalAmount * commissionRate);
      const taskerEarnings = proposalAmount - platformFee;
      
      // Get tasker's current tier for logging
      const currentTier = tasker?.currentTier || 'bronze';
      
      console.log(`💰 Proposal acceptance payment breakdown:`);
      console.log(`   Tasker: ${tasker.firstName} ${tasker.lastName} (Tier: ${currentTier.toUpperCase()})`);
      console.log(`   Total Amount: $${proposalAmount.toFixed(2)} AUD`);
      console.log(`   Platform Fee (${(commissionRate * 100).toFixed(0)}%): $${platformFee.toFixed(2)} AUD`);
      console.log(`   Tasker Earnings: $${taskerEarnings.toFixed(2)} AUD`);

      try {
        // Get user details for enhanced Stripe Dashboard metadata
        const posterUser = await dataStorage.getUser(userId);
        const taskerUser = await dataStorage.getUser(proposal.userId);
        
        if (!posterUser || !taskerUser) {
          return res.status(400).json({ error: 'User details not found' });
        }
        
        let paymentIntent;
        
        // Check if tasker has verified Stripe Connect account
        const taskerStripeAccount = await db.select()
          .from(stripeAccounts)
          .where(eq(stripeAccounts.userId, proposal.userId))
          .limit(1);
        
        const hasVerifiedConnectAccount = taskerStripeAccount.length > 0 && 
          taskerStripeAccount[0].chargesEnabled && 
          taskerStripeAccount[0].onboardingComplete;
        
        if (paymentMethodId) {
          console.log(`💳 Processing payment through Stripe Demo Account`);
          console.log(`   Payment Intent ID: ${paymentMethodId}`);
          console.log(`   Amount: $${(proposalAmount).toFixed(2)} AUD`);

          // Verify the payment intent exists and is valid
          try {
            const existingPaymentIntent = await stripe.paymentIntents.retrieve(paymentMethodId);
            console.log(`✅ Payment Intent verified: ${existingPaymentIntent.status}`);
            
            if (existingPaymentIntent.status !== 'requires_capture' && existingPaymentIntent.status !== 'succeeded') {
              console.log(`❌ Payment Intent status not ready for capture: ${existingPaymentIntent.status}`);
              return res.status(400).json({ 
                error: `Payment not ready for processing. Status: ${existingPaymentIntent.status}` 
              });
            }
            
            // Capture payment if it requires capture (server-side capture for reliability)
            if (existingPaymentIntent.status === 'requires_capture') {
              console.log(`💳 Capturing payment server-side for better reliability: ${paymentMethodId}`);
              try {
                const capturedPayment = await stripe.paymentIntents.capture(paymentMethodId);
                paymentIntent = capturedPayment;
                console.log(`✅ Payment captured successfully: ${capturedPayment.status}`);
              } catch (captureError: any) {
                console.error(`❌ Payment capture failed: ${captureError.message}`);
                return res.status(400).json({ 
                  error: `Payment capture failed: ${captureError.message}` 
                });
              }
            } else {
              paymentIntent = existingPaymentIntent;
            }
          } catch (error: any) {
            console.error(`❌ Invalid Payment Intent ID: ${paymentMethodId}`, error.message);
            return res.status(400).json({ error: 'Invalid payment intent' });
          }

          // Payment intent has been confirmed and captured server-side for reliability
          // For Connect accounts, we'll create a transfer after job completion
          if (hasVerifiedConnectAccount) {
            console.log(`🔗 Stripe Connect account available for future transfer`);
            console.log(`   Tasker Connect Account: ${taskerStripeAccount[0].stripeAccountId}`);
            console.log(`   Platform Fee: $${(platformFee / 100).toFixed(2)} AUD`);
            console.log(`   Tasker Earnings: $${(taskerEarnings / 100).toFixed(2)} AUD`);
          } else {
            console.log(`💳 Standard payment processing - Connect transfer not available`);
          }
        } else {
          console.log(`⚠️ No payment method provided - acceptance without payment`);
          paymentIntent = null;
        }

        if (paymentIntent) {
          console.log(`💳 Payment Intent created for Stripe Dashboard: ${paymentIntent.id}`);
          console.log(`   Amount: $${(proposalAmount).toFixed(2)} AUD`);
          console.log(`   Platform Fee: $${(platformFee / 100).toFixed(2)} AUD`);
          console.log(`   Job: ${job.title} (#${job.id})`);
          console.log(`   Transfer Group: job_${job.id}_proposal_${proposalId}`);
        }

        // Update proposal and job with payment information
        const acceptedProposal = await dataStorage.acceptProposal(proposalId, userId);

        await dataStorage.updateJob(proposal.jobId, {
          assignedTaskerId: proposal.userId,
          status: 'accepted',
          finalPrice: proposal.proposedPrice,
          stripePaymentIntentId: paymentIntent?.id || null,
          stripeTransferGroup: `job_${job.id}_proposal_${proposalId}`,
          paymentStatus: paymentIntent ? (paymentIntent.status === 'succeeded' ? 'payment_held' : 'payment_pending') : 'pending',
          platformFee,
          taskerEarnings
        });

        // Create private conversation
        const existingConversation = await dataStorage.getConversation(job.id, job.userId, proposal.userId);
        if (!existingConversation) {
          await dataStorage.createConversation({
            jobId: job.id,
            posterId: job.userId,
            taskerId: proposal.userId,
            status: 'active'
          });
        }

        // Send real-time notification to tasker
        try {
          await NotificationHelpers.proposalStatusChanged(proposal, job, 'accepted');
        } catch (notificationError) {
          console.error('Error sending proposal acceptance notification:', notificationError);
        }

        res.json({ 
          proposal: acceptedProposal, 
          paymentStatus: paymentIntent?.status || 'pending',
          paymentSecured: paymentIntent ? paymentIntent.status === 'succeeded' : false
        });

      } catch (stripeError: any) {
        console.error('Stripe payment error:', stripeError);
        
        if (stripeError.type === 'StripeCardError') {
          return res.status(400).json({ 
            error: 'Payment failed. Please try using a different payment method.',
            paymentError: true,
            stripeError: stripeError.message
          });
        }
        
        return res.status(500).json({ 
          error: 'Payment processing failed. Please try again.',
          paymentError: true
        });
      }

    } catch (error) {
      console.error('Error accepting proposal:', error);
      res.status(500).json({ error: 'Failed to accept proposal' });
    }
  });

  // Task Completion Routes
  app.patch('/api/jobs/:id/mark-complete', isAuthenticated, async (req, res) => {
    try {
      const jobId = parseInt(req.params.id);
      const userId = req.user?.id;

      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Verify the user is the assigned tasker
      if (job.assignedTaskerId !== userId) {
        return res.status(403).json({ error: 'Only the assigned tasker can mark job as complete' });
      }

      // Update job status to completed_by_tasker (requires poster approval for payment release)
      await dataStorage.updateJob(jobId, {
        status: 'completed_by_tasker',
        completedByTaskerAt: new Date()
      });

      // Send real-time notification to poster
      try {
        const taskerName = `${req.user?.firstName || 'Unknown'} ${req.user?.lastName || 'User'}`;
        await NotificationHelpers.jobCompleted(job, taskerName);
      } catch (notificationError) {
        console.error('Error sending job completion notification:', notificationError);
      }

      res.json({ message: 'Job marked as complete. Awaiting poster approval for payment release.' });
    } catch (error) {
      console.error('Error marking job complete:', error);
      res.status(500).json({ error: 'Failed to mark job complete' });
    }
  });

  // Payment Release Route
  app.patch('/api/jobs/:id/release-payment', isAuthenticated, async (req, res) => {
    try {
      console.log('🔄 Payment release attempt:', {
        jobId: req.params.id,
        userId: req.user?.id,
        timestamp: new Date().toISOString()
      });

      const jobId = parseInt(req.params.id);
      const userId = req.user?.id;

      if (!userId) {
        console.error('❌ Payment release failed: No user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const job = await dataStorage.getJob(jobId);
      if (!job) {
        console.error('❌ Payment release failed: Job not found', { jobId });
        return res.status(404).json({ error: 'Job not found' });
      }

      console.log('📋 Job details:', {
        jobId: job.id,
        status: job.status,
        paymentStatus: job.paymentStatus,
        userId: job.userId,
        requestUserId: userId,
        assignedTaskerId: job.assignedTaskerId,
        taskerEarnings: job.taskerEarnings
      });

      // Verify the user is the poster
      if (job.userId !== userId) {
        console.error('❌ Payment release failed: Not authorized', { 
          jobUserId: job.userId, 
          requestUserId: userId 
        });
        return res.status(403).json({ error: 'Only the job poster can release payment' });
      }

      // Check if job is in a valid state for payment release
      const validStatuses = ['completed_by_tasker', 'completed'];
      if (!validStatuses.includes(job.status)) {
        console.error('❌ Payment release failed: Invalid job status', { 
          status: job.status, 
          validStatuses 
        });
        return res.status(400).json({ error: 'Job must be completed before payment can be released' });
      }

      // Check if payment has already been released
      if (job.paymentStatus === 'released') {
        console.error('❌ Payment release failed: Already released', { 
          paymentStatus: job.paymentStatus 
        });
        return res.status(400).json({ error: 'Payment has already been released for this job' });
      }

      // Check if there's an assigned tasker
      if (!job.assignedTaskerId) {
        console.error('❌ Payment release failed: No assigned tasker', { jobId });
        return res.status(400).json({ error: 'No tasker assigned to this job' });
      }

      // Get tasker's Stripe Connect account
      const tasker = await dataStorage.getUser(job.assignedTaskerId);
      if (!tasker) {
        console.error('❌ Payment release failed: Tasker not found', { 
          taskerId: job.assignedTaskerId 
        });
        return res.status(400).json({ error: 'Tasker not found' });
      }

      if (!tasker.stripeConnectAccountId) {
        console.error('❌ Payment release failed: No Stripe account', { 
          taskerId: job.assignedTaskerId,
          taskerEmail: tasker.email
        });
        return res.status(400).json({ error: 'Tasker Stripe account not found' });
      }

      // Validate tasker earnings
      if (!job.taskerEarnings || job.taskerEarnings <= 0) {
        console.error('❌ Payment release failed: Invalid tasker earnings', { 
          taskerEarnings: job.taskerEarnings 
        });
        return res.status(400).json({ error: 'Invalid payment amount' });
      }

      try {
        let transfer;
        
        console.log('💳 Processing payment transfer:', {
          amount: job.taskerEarnings,
          destination: tasker.stripeConnectAccountId,
          isTestAccount: tasker.stripeConnectAccountId?.startsWith('acct_test_'),
          isDevelopment: process.env.NODE_ENV === 'development'
        });
        
        // For UAT testing or test accounts, simulate transfer
        if (tasker.stripeConnectAccountId?.startsWith('acct_test_') || 
            process.env.NODE_ENV === 'development') {
          console.log(`🧪 UAT Mode: Simulating payment transfer for test account`);
          transfer = {
            id: `tr_test_${Date.now()}`,
            amount: job.taskerEarnings,
            currency: 'aud',
            destination: tasker.stripeConnectAccountId,
            status: 'paid'
          };
        } else {
          // Create actual transfer to tasker's Connect account
          transfer = await stripe.transfers.create({
            amount: job.taskerEarnings,
            currency: 'aud',
            destination: tasker.stripeConnectAccountId,
            transfer_group: job.stripeTransferGroup!,
            metadata: {
              jobId: job.id.toString(),
              taskerId: job.assignedTaskerId.toString()
            }
          });
        }

        // Update job with payment release info
        await dataStorage.updateJob(jobId, {
          status: 'completed',
          paymentStatus: 'released',
          stripeTransferId: transfer.id,
          paymentReleasedAt: new Date(),
          completedAt: new Date()
        });

        // Generate and send invoice email after payment release
        try {
          // Get poster details and accepted proposal for correct pricing
          const poster = await dataStorage.getUser(job.userId);
          
          // Get the accepted proposal to use the correct agreed-upon price
          const [acceptedProposal] = await db.select()
            .from(proposals)
            .where(and(eq(proposals.jobId, job.id), eq(proposals.status, 'accepted')))
            .limit(1);
          
          if (poster && poster.email) {
            // Get the accepted proposal to use the correct agreed-upon price
            const [acceptedProposal] = await db.select()
              .from(proposals)
              .where(and(eq(proposals.jobId, job.id), eq(proposals.status, 'accepted')))
              .limit(1);
            
            if (acceptedProposal) {
              const agreedPrice = acceptedProposal.proposedPrice / 100; // Convert from cents to dollars
              const platformFee = Math.round(agreedPrice * 0.12 * 100) / 100; // 12% platform fee (Bronze tier)
              const taskerEarnings = agreedPrice - platformFee; // Remaining amount to tasker
              
              await generateAndSendInvoice({
                jobId: job.id,
                jobTitle: job.title,
                amount: agreedPrice, // Use agreed proposal price
                currency: 'AUD',
                paymentIntentId: job.stripePaymentIntentId || transfer.id,
                posterEmail: poster.email,
                posterName: `${poster.firstName} ${poster.lastName}`,
                platformFee: platformFee, // Calculated 12% platform fee
                taskerEarnings: taskerEarnings // Calculated tasker earnings
              });
              console.log(`📧 Invoice email sent to poster ${poster.email} for payment release: ${job.title} (Agreed Price: $${agreedPrice})`);
            } else {
              console.log('⚠️ Cannot send invoice - accepted proposal not found for job', job.id);
            }
          } else {
            console.log('⚠️ Cannot send invoice - poster email not found');
          }
        } catch (emailError) {
          console.error('Invoice email error:', emailError);
        }

        // Create notification for tasker
        await dataStorage.createNotification({
          userId: job.assignedTaskerId!,
          type: 'payment_released',
          title: 'Payment Released!',
          message: `Payment for "${job.title}" has been released to your account. Invoice sent via email.`,
          data: JSON.stringify({ jobId: job.id, amount: job.taskerEarnings }),
        });

        // Send real-time notification
        const taskerConnection = connectedUsers.get(job.assignedTaskerId!);
        if (taskerConnection && taskerConnection.readyState === WebSocket.OPEN) {
          taskerConnection.send(JSON.stringify({
            type: 'payment_released',
            data: {
              jobId: job.id,
              jobTitle: job.title,
              amount: job.taskerEarnings
            }
          }));
        }

        res.json({ message: 'Payment released successfully', transferId: transfer.id });
      } catch (stripeError: any) {
        console.error('Stripe transfer error:', stripeError);
        return res.status(500).json({ error: 'Failed to release payment' });
      }

    } catch (error) {
      console.error('Error releasing payment:', error);
      res.status(500).json({ error: 'Failed to release payment' });
    }
  });

  // Dispute Creation Route
  app.post('/api/jobs/:id/create-dispute', isAuthenticated, upload.array('attachments', 5), async (req, res) => {
    try {
      const jobId = parseInt(req.params.id);
      const userId = req.user?.id;
      const { description } = req.body;

      if (!description) {
        return res.status(400).json({ error: 'Dispute description is required' });
      }

      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Verify the user is the poster
      if (job.userId !== userId) {
        return res.status(403).json({ error: 'Only the job poster can create a dispute' });
      }

      if (job.status !== 'completed_by_tasker' && job.status !== 'completed') {
        return res.status(400).json({ error: 'Can only dispute jobs that have been completed' });
      }

      const proposal = await dataStorage.getAcceptedProposal(jobId);
      if (!proposal) {
        return res.status(404).json({ error: 'Accepted proposal not found' });
      }

      // Handle file uploads
      const attachments = (req.files as Express.Multer.File[])?.map(file => file.filename) || [];

      // Create dispute record
      const dispute = await dataStorage.createPaymentDispute({
        jobId: job.id,
        posterId: userId,
        taskerId: job.assignedTaskerId!,
        proposalId: proposal.id,
        description,
        attachments,
        jobTitle: job.title,
        proposalAmount: proposal.proposedPrice,
        taskDate: job.timelineDate
      });

      // Update job status
      await dataStorage.updateJob(jobId, {
        status: 'under_dispute',
        disputeRaisedAt: new Date()
      });

      // Send email to support using SendGrid
      try {
        console.log('📧 Attempting to send dispute email...');
        const emailSent = await notificationService.sendDisputeEmail(dispute, job, req.user, req.files as Express.Multer.File[]);
        
        if (emailSent) {
          console.log('✅ Dispute email sent successfully');
          await dataStorage.updatePaymentDispute(dispute.id, {
            supportEmailSent: true
          });
        } else {
          console.log('❌ Dispute email failed to send');
        }
      } catch (emailError) {
        console.error('❌ Failed to send dispute email:', emailError);
      }

      // Create notification for tasker
      await dataStorage.createNotification({
        userId: job.assignedTaskerId!,
        type: 'dispute_raised',
        title: 'Dispute Raised',
        message: 'A dispute has been raised by the Poster. Our customer service team will review and get back to both parties within 2 business days.',
        data: JSON.stringify({ jobId: job.id, disputeId: dispute.id }),
      });

      // Send real-time notification
      const taskerConnection = connectedUsers.get(job.assignedTaskerId!);
      if (taskerConnection && taskerConnection.readyState === WebSocket.OPEN) {
        taskerConnection.send(JSON.stringify({
          type: 'dispute_raised',
          data: {
            jobId: job.id,
            jobTitle: job.title,
            disputeId: dispute.id
          }
        }));
      }

      res.json({ message: 'Dispute created successfully', disputeId: dispute.id });
    } catch (error) {
      console.error('Error creating dispute:', error);
      res.status(500).json({ error: 'Failed to create dispute' });
    }
  });

  app.patch('/api/proposals/:id/reject', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.id);
      const userId = req.user?.id;

      // Null safety guard for user ID
      if (!userId) {
        console.log('Null safety guard triggered: reject proposal endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const proposal = await dataStorage.rejectProposal(proposalId, userId);
      if (!proposal) {
        return res.status(404).json({ error: 'Proposal not found or unauthorized' });
      }

      // Get job details for notification
      const job = await dataStorage.getJob(proposal.jobId);
      if (job) {
        // Create notification for tasker
        await dataStorage.createNotification({
          userId: proposal.userId,
          type: 'proposal_rejected',
          title: 'Proposal Not Selected',
          message: `Your proposal for "${job.title}" was not selected`,
          data: JSON.stringify({ jobId: job.id, proposalId: proposal.id }),
        });

        // Send real-time notification via WebSocket
        const taskerConnection = connectedUsers.get(proposal.userId);
        if (taskerConnection && taskerConnection.readyState === WebSocket.OPEN) {
          taskerConnection.send(JSON.stringify({
            type: 'proposal_rejected',
            data: {
              jobId: job.id,
              jobTitle: job.title,
              proposalId: proposal.id,
            }
          }));
        }
      }

      res.json(proposal);
    } catch (error) {
      console.error('Error rejecting proposal:', error);
      res.status(500).json({ error: 'Failed to reject proposal' });
    }
  });

  // Private Messaging Routes (activated after proposal acceptance)
  app.get('/api/conversations', isAuthenticated, async (req, res) => {
    try {
      const userId = req.user?.id;
      const conversations = await dataStorage.getUserConversations(userId);
      res.json(conversations);
    } catch (error) {
      console.error('Error fetching conversations:', error);
      res.status(500).json({ error: 'Failed to fetch conversations' });
    }
  });

  app.get('/api/conversations/job/:jobId', isAuthenticated, async (req, res) => {
    try {
      const jobId = parseInt(req.params.jobId);
      const userId = req.user?.id;
      
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Find conversation for this job where user is either poster or tasker
      const conversations = await dataStorage.getUserConversations(userId);
      const conversation = conversations.find(conv => conv.jobId === jobId);
      
      if (!conversation) {
        return res.status(404).json({ error: 'Conversation not found for this job' });
      }

      // Get conversation messages
      const messages = await dataStorage.getConversationMessages(conversation.id);
      
      // Return conversation with messages
      res.json({
        ...conversation,
        messages: messages || []
      });
    } catch (error) {
      console.error('Error fetching conversation by job ID:', error);
      res.status(500).json({ error: 'Failed to fetch conversation' });
    }
  });

  app.get('/api/conversations/:id/messages', isAuthenticated, async (req, res) => {
    try {
      const conversationId = parseInt(req.params.id);
      const messages = await dataStorage.getConversationMessages(conversationId);
      res.json(messages);
    } catch (error) {
      console.error('Error fetching messages:', error);
      res.status(500).json({ error: 'Failed to fetch messages' });
    }
  });

  app.post('/api/conversations/:id/messages', isAuthenticated, async (req, res) => {
    try {
      const conversationId = parseInt(req.params.id);
      const userId = req.user?.id;
      const { content, attachments } = req.body;

      // Null safety guard for user ID
      if (!userId) {
        console.log('Null safety guard triggered: send message endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const messageData = {
        conversationId,
        senderId: userId,
        content,
        attachments: attachments || [],
        messageType: 'text'
      };

      const message = await dataStorage.sendMessage(messageData);
      
      // Send real-time notification using NotificationHelpers
      const conversations = await dataStorage.getUserConversations(userId);
      const conversation = conversations.find(c => c.id === conversationId);
      
      if (conversation) {
        const otherUserId = userId === conversation.poster?.id ? conversation.tasker?.id : conversation.poster?.id;
        if (otherUserId) {
          const user = await dataStorage.getUser(userId);
          const senderName = user ? `${user.firstName} ${user.lastName}`.trim() : 'User';
          
          // Use NotificationHelpers to send proper notification with sound alert
          await NotificationHelpers.messageSent(conversation, message, senderName, otherUserId);
          console.log(`💬 Message notification sent from ${senderName} to user ${otherUserId}`);
        }
      }
      
      res.json(message);
    } catch (error) {
      console.error('Error sending message:', error);
      res.status(500).json({ error: 'Failed to send message' });
    }
  });

  // Tasker Dashboard Routes
  app.get("/api/tasker/earnings", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const filter = req.query.filter as string || 'last30days';
      
      if (!userId || isNaN(userId)) {
        console.error("Invalid user ID in tasker earnings request:", userId);
        return res.status(400).json({ error: "Invalid user ID" });
      }
      
      const earnings = await dataStorage.getTaskerEarnings(userId, filter);
      res.json(earnings);
    } catch (error: any) {
      console.error("Tasker earnings error:", error);
      res.status(500).json({ error: "Failed to get tasker earnings" });
    }
  });

  app.get("/api/tasker/active-jobs", isAuthenticated, async (req: any, res) => {
    try {
      const taskerId = req.user?.id;
      
      // Null safety guard for user ID
      if (!taskerId) {
        console.log('Null safety guard triggered: active jobs endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }
      
      console.log(`🔧 Fetching active jobs for tasker ${taskerId}`);
      const activeJobs = await dataStorage.getActiveJobsForTasker(taskerId);
      console.log(`📋 Found ${activeJobs.length} active jobs for tasker ${taskerId}:`, activeJobs.map(j => ({ id: j.id, title: j.title, status: j.status })));
      res.json(activeJobs);
    } catch (error) {
      console.error("Error fetching active jobs:", error);
      res.status(500).json({ error: "Failed to fetch active jobs" });
    }
  });

  app.get("/api/tasker/completed-jobs", isAuthenticated, async (req: any, res) => {
    try {
      const taskerId = req.user?.id;
      
      // Null safety guard for user ID
      if (!taskerId) {
        console.log('Null safety guard triggered: completed jobs endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }
      
      const completedJobs = await dataStorage.getCompletedJobsForTasker(taskerId);
      res.json(completedJobs);
    } catch (error) {
      console.error("Error fetching completed jobs:", error);
      res.status(500).json({ error: "Failed to fetch completed jobs" });
    }
  });

  // Notifications Routes
  app.get('/api/notifications', isAuthenticated, async (req, res) => {
    try {
      const userId = req.user?.id;
      
      // Null safety guard for user ID
      if (!userId) {
        console.log('Null safety guard triggered: notifications endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }
      
      const notifications = await dataStorage.getNotifications(userId);
      res.json(notifications);
    } catch (error) {
      console.error('Error fetching notifications:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  app.patch('/api/notifications/:id/read', isAuthenticated, async (req, res) => {
    try {
      const notificationId = parseInt(req.params.id);
      await dataStorage.markNotificationRead(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  app.patch('/api/notifications/mark-all-read', isAuthenticated, async (req, res) => {
    try {
      const userId = req.user?.id;
      await dataStorage.markAllNotificationsAsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark notifications as read' });
    }
  });

  // Messaging API Routes
  
  // Get conversations for current user
  app.get('/api/conversations', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "User not authenticated" });
      }
      
      const conversations = await dataStorage.getUserConversations(userId);
      
      // Disable caching to ensure fresh data for chat history preservation
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      
      res.json(conversations);

    } catch (error) {
      console.error("Error fetching conversations:", error);
      res.status(500).json({ error: "Failed to fetch conversations" });
    }
  });

  // Get messages for a specific conversation (with Twilio integration support)
  app.get('/api/conversations/:id/messages', isAuthenticated, async (req: any, res) => {
    try {
      const conversationId = parseInt(req.params.id);
      const userId = req.user?.id;
      
      if (!userId) {
        return res.status(401).json({ error: "User not authenticated" });
      }
      
      console.log('📖 Fetching messages via messaging service (with Twilio support)');
      
      // Use messaging service abstraction layer (supports both WebSocket and Twilio)
      const messages = await messagingService.getConversationMessages(conversationId, userId);
      res.json(messages);
    } catch (error) {
      console.error("Error fetching messages:", error);
      res.status(500).json({ error: "Failed to fetch messages" });
    }
  });

  // Send a message in a conversation (with Twilio integration support)
  app.post('/api/conversations/:id/messages', isAuthenticated, async (req: any, res) => {
    try {
      const conversationId = parseInt(req.params.id);
      const userId = req.user?.id;
      const { content, attachments, imageUrl, imageName, messageType } = req.body;
      
      if (!userId) {
        return res.status(401).json({ error: "User not authenticated" });
      }
      
      console.log('📨 Processing message via messaging service (with Twilio support)');
      
      // Use messaging service abstraction layer (supports both WebSocket and Twilio)
      const message = await messagingService.sendMessage({
        conversationId,
        senderId: userId,
        content,
        attachments: attachments || [],
        imageUrl: imageUrl || null,
        imageName: imageName || null,
        messageType: messageType || 'text'
      });
      
      // Legacy notification handling (will be replaced by messaging service)
      const conversations = await dataStorage.getUserConversations(userId);
      const conversation = conversations.find(c => c.id === conversationId);
      
      if (conversation) {
        const otherUserId = userId === conversation.poster.id ? conversation.tasker.id : conversation.poster.id;
        const senderName = req.user ? `${req.user.firstName} ${req.user.lastName}`.trim() : 'User';
        
        console.log(`📨 Legacy notification system triggered for backward compatibility`);
        
        // Get updated unread count for real-time badge update
        const unreadMessages = await dataStorage.getUnreadMessageCount(otherUserId);
        
        // Broadcast real-time badge update to receiver
        broadcastBadgeUpdate(otherUserId, unreadMessages, true, {
          message: `New message from ${senderName}`,
          conversationId: conversationId
        });
      }
      
      res.json(message);
    } catch (error) {
      console.error("Error sending message:", error);
      res.status(500).json({ error: "Failed to send message" });
    }
  });

  // Unread message count endpoint for PWA notifications
  app.get('/api/messaging/unread-count', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }
      
      const unreadCount = await dataStorage.getUnreadMessageCount(userId);
      res.json({ unreadCount });
    } catch (error) {
      console.error('Error fetching unread message count:', error);
      res.status(500).json({ error: 'Failed to fetch unread count', unreadCount: 0 });
    }
  });

  // ===== DISABLED: LEGACY POSTGRESQL AUTHENTICATION ENDPOINTS =====
  // These routes cause hybrid authentication conflicts with Clerk
  // Frontend should use Clerk components directly instead
  
  /*
  // DISABLED: Legacy login endpoint that conflicts with Clerk
  app.post('/api/auth/login', async (req, res) => {
    try {
      const { email, password } = req.body;
      
      if (!email || !password) {
        return res.status(400).json({ 
          error: "Email and password are required" 
        });
      }

      // In Clerk-only mode, we just validate that the user exists in our database
      // The actual authentication is handled by Clerk on the frontend
      const existingUser = await dataStorage.getUserByEmail(email);
      
      if (!existingUser) {
        return res.status(401).json({ 
          error: "Invalid credentials" 
        });
      }

      console.log('✅ User found in database:', existingUser.id);
      
      res.json({
        success: true,
        user: existingUser,
        message: "Login validated - complete authentication with Clerk"
      });

    } catch (error) {
      console.error('❌ Login failed:', error);
      res.status(500).json({
        error: "Login failed",
        message: error instanceof Error ? error.message : "Unknown error occurred"
      });
    }
  });

  // Enhanced logout endpoint with accidental logout protection
  app.post('/api/auth/logout', (req, res) => {
    // Critical debugging to find what's triggering unintended logouts
    const debugInfo = {
      timestamp: new Date().toISOString(),
      sessionID: req.sessionID,
      userEmail: req.user?.email,
      referer: req.get('Referer'),
      userAgent: req.get('User-Agent'),
      path: req.originalUrl,
      method: req.method
    };
    
    console.log('🚪 LOGOUT ATTEMPT:', debugInfo);
    
    // Check if this is an accidental logout from dashboard navigation
    const referer = req.get('Referer') || '';
    const isAccidentalLogout = referer.includes('dashboard') || 
                              referer.includes('job-posted-success') ||
                              referer.includes('job-success');
    
    if (isAccidentalLogout) {
      console.error('🚨 BLOCKING ACCIDENTAL LOGOUT from:', referer);
      return res.status(400).json({
        error: 'Logout blocked',
        message: 'Logout attempt from protected page blocked',
        referer: referer,
        timestamp: debugInfo.timestamp
      });
    }
    
    // Enhanced session validation before logout
    if (!req.session) {
      console.error('❌ LOGOUT FAILED: No session middleware');
      return res.status(500).json({
        error: 'Session middleware not available',
        message: 'Cannot logout without session support'
      });
    }
    
    if (!req.user) {
      console.warn('⚠️ LOGOUT ATTEMPT: No user in session');
      return res.json({
        success: true,
        message: 'Already logged out',
        timestamp: debugInfo.timestamp
      });
    }
    
    try {
      // Safe logout with proper error handling
      req.logout((err) => {
        if (err) {
          console.error('❌ Passport logout error:', err.message);
          console.error('Full error:', err);
          
          // Try manual session cleanup if passport fails
          try {
            req.session.destroy((sessionErr) => {
              if (sessionErr) {
                console.error('❌ Manual session cleanup failed:', sessionErr);
                return res.status(500).json({
                  error: 'Logout failed completely',
                  details: err.message
                });
              }
              
              res.clearCookie('mijobs.sid');
              console.log('✅ Manual session cleanup successful');
              res.json({
                success: true,
                message: 'Logged out with manual cleanup',
                timestamp: debugInfo.timestamp
              });
            });
          } catch (cleanupError) {
            console.error('❌ Critical logout failure:', cleanupError);
            res.status(500).json({
              error: 'Critical logout failure',
              message: 'Please clear your browser cookies manually'
            });
          }
          return;
        }
        
        // Normal logout flow
        req.session.destroy((sessionErr) => {
          if (sessionErr) {
            console.error('❌ Session destruction failed:', sessionErr);
            // Still try to clear cookie
            res.clearCookie('mijobs.sid');
            return res.status(500).json({
              error: 'Session cleanup failed',
              details: sessionErr.message
            });
          }
          
          res.clearCookie('mijobs.sid');
          console.log('✅ SUCCESSFUL LOGOUT:', debugInfo.userEmail);
          
          res.json({
            success: true,
            message: 'Logged out successfully',
            timestamp: debugInfo.timestamp
          });
        });
      });
      
    } catch (criticalError) {
      console.error('❌ CRITICAL LOGOUT ERROR:', criticalError);
      
      // Emergency cleanup attempt
      try {
        res.clearCookie('mijobs.sid');
        res.status(500).json({
          error: 'Critical logout error',
          message: criticalError.message,
          timestamp: debugInfo.timestamp
        });
      } catch (responseError) {
        console.error('❌ Cannot send error response:', responseError);
      }
    }
  });

  // Clerk webhook endpoint for user synchronization
  app.post('/api/webhooks/clerk', express.raw({ type: 'application/json' }), async (req, res) => {
    try {
      console.log('🔔 Webhook received');
      
      // In production, you'd verify the webhook signature here
      // For now, we'll just log the event
      
      let event;
      try {
        // Handle both Buffer and string bodies
        const bodyStr = Buffer.isBuffer(req.body) ? req.body.toString() : req.body;
        event = JSON.parse(bodyStr);
      } catch (parseError) {
        console.error('❌ Failed to parse webhook body:', parseError);
        console.error('❌ Body type:', typeof req.body);
        console.error('❌ Body content:', req.body);
        return res.status(400).json({ error: 'Invalid JSON' });
      }

      console.log('🔔 Event type:', event.type);

      switch (event.type) {
        case 'user.created':
          console.log('👤 User created:', event.data.id);
          break;
        case 'user.updated':
          console.log('👤 User updated:', event.data.id);
          break;
        case 'user.deleted':
          console.log('👤 User deleted:', event.data.id);
          break;
        default:
          console.log('🔔 Unhandled event type:', event.type);
      }

      res.status(200).json({ received: true });

    } catch (error) {
      console.error('❌ Webhook processing failed:', error);
      res.status(500).json({ error: 'Webhook processing failed' });
    }
  });

  // Simple test endpoint to check if this section works
  app.post('/api/auth/test-signup', async (req, res) => {
    console.log('🧪 [TEST SIGNUP] Test endpoint reached!');
    res.json({ success: true, message: 'Test signup endpoint working!' });
  });

  // Test endpoint with different path to check if issue is with /api/auth/ specifically
  app.post('/api/firebase-signup-test', async (req, res) => {
    console.log('🔥 [FIREBASE TEST] Different path test endpoint reached!');
    res.json({ success: true, message: 'Firebase test endpoint working!', path: '/api/firebase-signup-test' });
  });

  // Firebase-based signup endpoint for comprehensive signup flow
  app.post('/api/auth/signup', async (req, res) => {
    try {
      console.log('🔥 [FIREBASE SIGNUP] Processing signup request...');
      console.log('📝 [FIREBASE SIGNUP] Request body keys:', Object.keys(req.body));
      
      // Validate required Firebase UID
      if (!req.body.firebaseUid) {
        return res.status(400).json({ 
          error: 'Firebase UID is required. Please ensure Firebase authentication completed successfully.' 
        });
      }

      // Check if Firebase UID already exists
      const existingUser = await dataStorage.getUserByFirebaseUid(req.body.firebaseUid);
      if (existingUser) {
        return res.status(409).json({ 
          error: 'An account with this Firebase UID already exists.' 
        });
      }

      // Preprocess the request data to ensure required fields
      const preprocessedData = {
        ...req.body,
        id: 0, // Will be set by database
        profileComplete: false,
        verified: false, // Users must verify email to earn verified badge
        password: 'Firebase@Auth123!', // Valid 12+ char password for Firebase users
        suburb: req.body.location || req.body.suburb || 'Unknown', // Map location to suburb with fallback
        accountType: req.body.accountType || 'poster', // Default account type
        userType: req.body.userType || 'poster', // 🎯 CRITICAL: Ensure userType is never undefined
        createdAt: new Date(),
        updatedAt: new Date(),
        // Ensure Firebase UID is included
        firebaseUid: req.body.firebaseUid
      };

      console.log('🔍 [BACKEND PREPROCESSING] userType set to:', preprocessedData.userType);
      console.log('📋 [BACKEND PREPROCESSING] accountType set to:', preprocessedData.accountType);

      // Validate the preprocessed data
      const signupData = insertUserSchema.parse(preprocessedData);

      console.log('✅ [FIREBASE SIGNUP] User data validated successfully');
      console.log('🔗 [FIREBASE SIGNUP] Firebase UID:', req.body.firebaseUid.substring(0, 8) + '...');

      // Create user in our database with Firebase UID link
      const dbUser = await dataStorage.createUser({
        ...signupData,
        verified: false // Users must verify email to earn verified badge
      });

      console.log('✅ [FIREBASE SIGNUP] Database user created:', dbUser.id);
      console.log('🎯 [RESPONSE CHECK] User object userType:', dbUser.userType);
      console.log('📋 [RESPONSE CHECK] User object accountType:', dbUser.accountType);

      // Handle guest posting - auto-create job if job data provided
      if (req.body.jobData && req.body.skipEmailVerification) {
        console.log('📋 [GUEST POSTING] Creating job for new user...');
        
        let createdJob = null;
        
        try {
          // Populate missing fields from user data
          const jobData = {
            ...req.body.jobData,
            userId: dbUser.id,
            contactName: req.body.jobData.contactName || `${signupData.firstName} ${signupData.lastName}`,
            contactPhone: req.body.jobData.contactPhone || signupData.phone,
            contactEmail: req.body.jobData.contactEmail || signupData.email,
            budget: req.body.jobData.budget || 100, // $1.00 minimum in cents
            // Ensure required fields have defaults
            locationType: req.body.jobData.locationType || 'online',
            timelineType: req.body.jobData.timelineType || 'flexible'
          };

          // Validate job data against schema before creating
          console.log('🔍 [GUEST POSTING] Validating job data before creation...');
          console.log('📋 [GUEST POSTING] Job data to validate:', JSON.stringify(jobData, null, 2));
          
          const validatedJobData = insertJobSchema.parse(jobData);
          console.log('✅ [GUEST POSTING] Job data validation successful');
          
          createdJob = await dataStorage.createJob(validatedJobData);
          console.log('✅ [GUEST POSTING] Job created successfully:', createdJob.id);

          return res.json({
            success: true,
            user: dbUser,
            job: createdJob,
            authenticationStatus: 'pending',
            message: "Account created and job posted successfully!"
          });
        } catch (jobError) {
          console.error('❌ [GUEST POSTING] Job creation failed:', jobError);
          
          // Return success for user creation, but note job creation failed
          return res.json({
            success: true,
            user: dbUser,
            job: null,
            authenticationStatus: 'partial',
            message: "Account created successfully! Please post your job manually.",
            jobError: "Job posting failed - please try again"
          });
        }
      } else {
        // Regular signup without job posting
        return res.json({
          success: true,
          user: dbUser,
          authenticationStatus: 'pending',
          message: "Account created successfully!"
        });
      }

    } catch (error) {
      console.error('❌ Signup failed:', error);
      
      // Return proper JSON error response
      if (error instanceof ZodError) {
        return res.status(400).json({
          error: "Validation failed",
          details: fromZodError(error).details
        });
      }

      // Handle Clerk-specific errors
      if (error && typeof error === 'object' && 'errors' in error) {
        const clerkError = error as any;
        if (clerkError.errors?.[0]?.code === 'form_identifier_exists') {
          return res.status(409).json({
            error: "Email address already exists",
            message: "An account with this email already exists. Please sign in instead."
          });
        }
      }

      return res.status(500).json({
        error: "Signup failed",
        message: error instanceof Error ? error.message : "Unknown error occurred"
      });
    }
  });

  // Public endpoint for resending verification codes during signup flow
  app.post('/api/auth/resend-signup-verification', async (req, res) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: 'Email is required' });
      }

      // Find user by email
      const user = await dataStorage.getUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Only allow resending for unverified users
      if (user.isVerifiedProfessional) {
        return res.status(400).json({ error: 'User is already verified' });
      }

      // Rate limiting: Check last verification sent time
      const now = new Date();
      if (user.lastVerificationSent) {
        const timeDiff = now.getTime() - user.lastVerificationSent.getTime();
        const minutesSinceLastSent = timeDiff / (1000 * 60);
        
        if (minutesSinceLastSent < 1) { // 1 minute rate limit
          return res.status(429).json({ 
            error: 'Please wait before requesting another verification code',
            retryAfter: Math.ceil(60 - (timeDiff / 1000))
          });
        }
      }

      // Generate 6-digit OTP
      const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
      const verificationExpiresAt = new Date(now.getTime() + 10 * 60 * 1000); // 10 minutes

      // Update user with verification code
      await dataStorage.updateUser(user.id, {
        verificationCode,
        verificationExpiresAt,
        lastVerificationSent: now
      });

      // Send verification email via OneSignal only
      let emailSent = false;
      
      try {
        emailSent = await oneSignalService.sendVerificationEmail(
          user.email,
          `${user.firstName} ${user.lastName}`,
          verificationCode
        );
        console.log('📧 OneSignal verification email result:', emailSent);
      } catch (error) {
        console.log('❌ OneSignal email failed:', error);
      }

      if (emailSent) {
        res.json({ 
          message: 'Verification code sent successfully',
          codeSent: true 
        });
      } else {
        res.status(500).json({ error: 'Failed to send verification email' });
      }
    } catch (error: any) {
      console.error('Error sending verification code:', error);
      res.status(500).json({ error: 'Failed to send verification code' });
    }
  });

  // OneSignal Test Route for amol+1@cogniva.com.au
  app.post('/api/onesignal/test', async (req, res) => {
    try {
      console.log('🧪 OneSignal Test Route Called');
      
      const { oneSignalTestSuite } = await import('./test-onesignal');
      await oneSignalTestSuite.runFullTestSuite();
      
      res.json({
        success: true,
        message: 'OneSignal test suite completed successfully',
        testEmail: 'amol+1@cogniva.com.au',
        timestamp: new Date().toISOString()
      });
      
    } catch (error: any) {
      console.error('❌ OneSignal test failed:', error);
      res.status(500).json({
        success: false,
        error: 'OneSignal test failed',
        details: error.message,
        timestamp: new Date().toISOString()
      });
    }
  });

  // Email OTP Verification endpoints (for authenticated users)
  app.post('/api/auth/send-verification-code', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      const user = await dataStorage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      if (user.isVerifiedProfessional) {
        return res.status(400).json({ error: 'User is already verified' });
      }

      // Rate limiting: Check last verification sent time
      const now = new Date();
      if (user.lastVerificationSent) {
        const timeDiff = now.getTime() - user.lastVerificationSent.getTime();
        const minutesSinceLastSent = timeDiff / (1000 * 60);
        
        if (minutesSinceLastSent < 1) { // 1 minute rate limit
          return res.status(429).json({ 
            error: 'Please wait before requesting another verification code',
            retryAfter: Math.ceil(60 - (timeDiff / 1000))
          });
        }
      }

      // Generate 6-digit OTP
      const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
      const verificationExpiresAt = new Date(now.getTime() + 10 * 60 * 1000); // 10 minutes

      // Update user with verification code
      await dataStorage.updateUser(userId, {
        verificationCode,
        verificationExpiresAt,
        lastVerificationSent: now
      });

      // Send verification email
      try {
        const emailContent = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #3B82F6;">Verify Your MiJobs Account</h2>
            <p>Hi ${user.firstName},</p>
            <p>Please use the following verification code to verify your email address:</p>
            <div style="background: #F3F4F6; padding: 20px; text-align: center; font-size: 24px; font-weight: bold; letter-spacing: 4px; margin: 20px 0;">
              ${verificationCode}
            </div>
            <p>This code will expire in 10 minutes.</p>
            <p>Once verified, you'll receive a "Verified Professional" badge on your profile!</p>
            <p>If you didn't request this verification, please ignore this email.</p>
            <p>Best regards,<br>The MiJobs Team</p>
          </div>
        `;

        // Send email using OneSignal service
        const emailSent = await oneSignalService.sendVerificationEmail(
          user.email,
          `${user.firstName} ${user.lastName}`,
          verificationCode
        );

        if (!emailSent) {
          return res.status(500).json({ error: 'Failed to send verification email' });
        }

        res.json({ 
          message: 'Verification code sent successfully',
          expiresAt: verificationExpiresAt.toISOString()
        });
      } catch (emailError) {
        console.error('Email sending error:', emailError);
        res.status(500).json({ error: 'Failed to send verification email' });
      }
    } catch (error) {
      console.error('Error sending verification code:', error);
      res.status(500).json({ error: 'Failed to send verification code' });
    }
  });

  // DISABLED: Old SendGrid verification endpoint - Firebase handles verification automatically
  app.post('/api/auth/verify-email', async (req: any, res) => {
    console.log('⚠️ [DEPRECATED] SendGrid verification endpoint called - Firebase handles verification');
    return res.status(200).json({ 
      success: true, 
      message: 'Firebase handles email verification automatically',
      error: 'User is already verified' // For frontend compatibility
    });
  });

  // Remove orphaned verification code - now handled by Firebase
      else if (email) {
        console.log('🔍 Unauthenticated user verification by email:', email);
        user = await dataStorage.getUserByEmail(email);
      } else {
        return res.status(400).json({ error: 'Email address is required for verification' });
      }

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      console.log('🔍 Found user for verification:', { id: user.id, email: user.email, isVerified: user.verified });

      if (user.isVerifiedProfessional) {
        return res.status(400).json({ error: 'User is already verified' });
      }

      // Check if verification code exists and is not expired
      if (!user.verificationCode || !user.verificationExpiresAt) {
        return res.status(400).json({ error: 'No verification code found. Please request a new code.' });
      }

      const now = new Date();
      if (now > user.verificationExpiresAt) {
        return res.status(400).json({ error: 'Verification code has expired. Please request a new code.' });
      }

      // Verify the code
      if (user.verificationCode !== code) {
        // Increment verification attempts
        const attempts = (user.verificationAttempts || 0) + 1;
        await dataStorage.updateUser(user.id, {
          verificationAttempts: attempts
        });

        // Block after too many attempts
        if (attempts >= 5) {
          await dataStorage.updateUser(user.id, {
            verificationCode: null,
            verificationExpiresAt: null
          });
          return res.status(429).json({ 
            error: 'Too many failed attempts. Please request a new verification code.' 
          });
        }

        return res.status(400).json({ 
          error: 'Invalid verification code. Please try again.',
          attemptsRemaining: 5 - attempts
        });
      }

      // Successful verification
      await dataStorage.updateUser(user.id, {
        verified: true,
        isVerifiedProfessional: true,
        verificationCode: null,
        verificationExpiresAt: null,
        verificationAttempts: 0
      });

      // Create notification for successful verification
      await dataStorage.createNotification({
        userId: user.id,
        type: 'verification_success',
        title: 'Email Verified Successfully!',
        message: 'Congratulations! You are now a Verified Professional on MiJobs.',
        data: JSON.stringify({ badge: 'Verified Professional' }),
      });

      // Log the user in automatically after successful verification  
      console.log('🔑 Logging in user after successful email verification:', user.id);
      req.login(user, (err) => {
        if (err) {
          console.error('Error logging in user after verification:', err);
          // Still return success for verification, just mention login issue
          return res.json({ 
            message: 'Email verified successfully! Please sign in to continue.',
            verified: true,
            isVerifiedProfessional: true,
            loginRequired: true
          });
        }
        
        console.log('✅ User automatically logged in after email verification');
        res.json({ 
          message: 'Email verified successfully! You are now a Verified Professional.',
          verified: true,
          isVerifiedProfessional: true,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            verified: true
          }
        });
      });
    } catch (error) {
      console.error('Error verifying email:', error);
      res.status(500).json({ error: 'Failed to verify email' });
    }
  });

  app.get('/api/auth/verification-status', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      const user = await dataStorage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({
        verified: user.verified || false,
        isVerifiedProfessional: user.isVerifiedProfessional || false,
        hasPendingVerification: !!(user.verificationCode && user.verificationExpiresAt && new Date() < user.verificationExpiresAt)
      });
    } catch (error) {
      console.error('Error checking verification status:', error);
      res.status(500).json({ error: 'Failed to check verification status' });
    }
  });

  // Password reset endpoints
  app.get('/api/auth/verify-reset-token', async (req, res) => {
    try {
      const { token, email } = req.query;
      
      if (!token || !email) {
        return res.status(400).json({ error: 'Token and email are required' });
      }
      
      // Verify reset token
      const user = await dataStorage.getUserByResetToken(token as string, email as string);
      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired reset token' });
      }
      
      res.json({ message: 'Token is valid' });
    } catch (error) {
      console.error('Reset token verification error:', error);
      res.status(500).json({ error: 'Failed to verify reset token' });
    }
  });

  app.post('/api/auth/forgot-password', async (req, res) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: 'Email is required' });
      }
      
      // Check if user exists
      const user = await dataStorage.getUserByEmail(email);
      if (!user) {
        // Don't reveal if user exists for security
        return res.json({ message: 'If you are a registered user, you will receive a password reset email shortly.' });
      }
      
      // Generate reset token
      const resetToken = crypto.randomBytes(32).toString('hex');
      const resetTokenExpiry = new Date(Date.now() + 3600000); // 1 hour from now
      
      // Save reset token to user
      await dataStorage.savePasswordResetToken(user.id, resetToken, resetTokenExpiry);
      
      // Send reset email
      const resetUrl = `${req.protocol}://${req.get('host')}/auth/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;
      
      await notificationService.sendPasswordResetEmail(email, user.firstName || 'User', resetUrl);
      
      res.json({ message: 'If you are a registered user, you will receive a password reset email shortly.' });
    } catch (error) {
      console.error('Password reset error:', error);
      res.status(500).json({ error: 'Failed to process password reset request' });
    }
  });

  app.post('/api/auth/reset-password', async (req, res) => {
    try {
      const { token, email, newPassword } = req.body;
      
      if (!token || !email || !newPassword) {
        return res.status(400).json({ error: 'Token, email, and new password are required' });
      }
      
      if (newPassword.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters long' });
      }
      
      // Verify reset token
      const user = await dataStorage.getUserByResetToken(token, email);
      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired reset token' });
      }
      
      // Hash new password
      const hashedPassword = await bcrypt.hash(newPassword, 10);
      
      // Update password and clear reset token
      await dataStorage.updateUserPassword(user.id, hashedPassword);
      await dataStorage.clearPasswordResetToken(user.id);
      
      res.json({ message: 'Password reset successfully' });
    } catch (error) {
      console.error('Password reset error:', error);
      res.status(500).json({ error: 'Failed to reset password' });
    }
  });
  */
  // END DISABLED LEGACY AUTHENTICATION ROUTES

  // ===== ACTIVE FIREBASE AUTHENTICATION ENDPOINTS =====
  
  // =============================================================================
  // FIX 5: Debug Endpoint (Add for troubleshooting)
  // =============================================================================
  
  // Add this temporary endpoint to debug session state
  app.get('/api/debug/session-state', (req, res) => {
    // Only enable in development
    if (process.env.NODE_ENV === 'production') {
      return res.status(404).json({ error: 'Not found' });
    }
    
    res.json({
      sessionID: req.sessionID,
      hasSession: !!req.session,
      hasUser: !!req.user,
      isAuthenticated: req.isAuthenticated?.(),
      userEmail: req.user?.email,
      sessionData: req.session ? Object.keys(req.session) : [],
      timestamp: new Date().toISOString()
    });
  });

  // Proposal notification endpoints
  app.get('/api/notifications/proposals/:userId', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const notifications = await dataStorage.getProposalNotifications(userId);
      const unreadCount = notifications.filter(n => !n.read).length;
      
      res.json({
        notifications,
        unreadCount
      });
    } catch (error) {
      console.error('Error fetching proposal notifications:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  app.post('/api/notifications/:notificationId/read', isAuthenticated, async (req, res) => {
    try {
      const notificationId = req.params.notificationId;
      await dataStorage.markProposalNotificationAsRead(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  app.post('/api/notifications/mark-all-read', isAuthenticated, async (req, res) => {
    try {
      const { userId } = req.body;
      await dataStorage.markAllProposalNotificationsAsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark all notifications as read' });
    }
  });

  // Unified notifications endpoint (matches frontend call) - available to all users
  app.get('/api/notifications/unified', async (req: any, res) => {
    try {
      const userId = req.user?.id;
      
      // For non-authenticated users, return empty array
      if (!userId) {
        console.log(`Returning empty notifications for non-authenticated user`);
        return res.json([]);
      }
      
      console.log(`Fetching notifications for user ${userId}`);
      
      const notifications = await dataStorage.getUnifiedNotifications(userId);
      console.log(`Returning ${notifications.length} notifications for user ${userId}`);
      
      // Add debug logging for sender information
      notifications.forEach(notif => {
        if (notif.type === 'message') {
          console.log(`Message notification: receiver=${notif.userId}, sender=${notif.senderId}, senderName=${notif.senderName}`);
        }
      });
      
      res.json(notifications || []);
    } catch (error) {
      console.error('Error in notifications endpoint:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  // OneSignal email test endpoint
  app.post('/api/onesignal/email-test', async (req, res) => {
    try {
      const { to, subject, message } = req.body;
      
      const testTo = to || 'amol+1@cogniva.com.au';
      const testSubject = subject || 'MiJobs OneSignal Email Test';
      const testMessage = message || '<h1>OneSignal Email Working!</h1><p>Your OneSignal email integration is operational. All email features are ready to use.</p>';
      
      console.log(`🧪 Testing OneSignal email to: ${testTo}`);
      
      const success = await oneSignalService.sendEmail({
        to: testTo,
        subject: testSubject,
        html: testMessage
      });
      
      if (success) {
        res.json({ 
          success: true, 
          message: `Test email sent successfully to ${testTo}`,
          details: {
            recipient: testTo,
            subject: testSubject,
            timestamp: new Date().toISOString()
          }
        });
      } else {
        res.status(500).json({ 
          success: false, 
          error: 'Email sending failed. Check OneSignal configuration.' 
        });
      }
    } catch (error) {
      console.error('OneSignal email test error:', error);
      res.status(500).json({ 
        success: false, 
        error: 'Email test failed: ' + (error as Error).message 
      });
    }
  });

  // SMS test endpoint
  app.post('/api/sms/test', isAuthenticated, async (req: any, res) => {
    try {
      const { phoneNumber, message, eventType } = req.body;
      
      if (!phoneNumber) {
        return res.status(400).json({ error: 'Phone number is required' });
      }

      // Import SMS service
      const { smsService } = await import('./sms-service');

      const testMessage = message || 'Test SMS from MiJobs platform - your notification system is working! This is a test message to verify SMS delivery.';
      const success = await smsService.testSMS(phoneNumber);

      if (success) {
        res.json({ 
          success: true, 
          message: `Test SMS sent successfully to ${phoneNumber}`,
          phoneNumber,
          testMessage
        });
      } else {
        res.status(500).json({ 
          success: false, 
          error: 'Failed to send test SMS. Please check SMS service configuration.' 
        });
      }
    } catch (error) {
      console.error('SMS test error:', error);
      res.status(500).json({ 
        success: false, 
        error: 'SMS test failed: ' + (error as Error).message 
      });
    }
  });

  // Test notification endpoint for demo
  app.post('/api/notifications/test', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Create demo notification
      const notification = {
        id: `demo_${Date.now()}`,
        userId: userId,
        type: 'demo',
        title: '🔔 Demo Notification',
        message: 'This is a test notification with sound alert! The notification system is working perfectly.',
        read: false,
        createdAt: new Date(), // Use Date object, not string
        jobId: null,
        proposalId: null
      };

      // Store in database using the unified notification system
      await dataStorage.createUnifiedNotification(notification);
      
      console.log(`✅ Demo notification created for user ${userId}`);
      res.json({ success: true, notification });
    } catch (error) {
      console.error('Error creating demo notification:', error);
      res.status(500).json({ error: 'Failed to create demo notification' });
    }
  });

  // Tasker onboarding completion endpoint
  app.post('/api/users/complete-tasker-onboarding', isAuthenticated, async (req, res) => {
    try {
      const userId = req.user?.id;
      
      // Null safety guard for user ID
      if (!userId) {
        console.log('Null safety guard triggered: complete tasker onboarding endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }
      const { 
        profileImage, 
        dateOfBirth, 
        bankBsb, 
        bankAccountNumber, 
        bankAccountName,
        billingAddress 
      } = req.body;

      // Validate required fields
      if (!profileImage || !dateOfBirth || !bankBsb || !bankAccountNumber || !bankAccountName || !billingAddress) {
        return res.status(400).json({ error: 'All fields are required for tasker onboarding' });
      }

      // Validate BSB format (6 digits)
      if (!/^\d{6}$/.test(bankBsb)) {
        return res.status(400).json({ error: 'BSB must be exactly 6 digits' });
      }

      // Validate account number format (6-10 digits)
      if (!/^\d{6,10}$/.test(bankAccountNumber)) {
        return res.status(400).json({ error: 'Account number must be 6-10 digits' });
      }

      // Validate age (must be 18+)
      const birthDate = new Date(dateOfBirth);
      const today = new Date();
      const age = today.getFullYear() - birthDate.getFullYear();
      const monthDiff = today.getMonth() - birthDate.getMonth();
      
      let actualAge = age;
      if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
        actualAge = age - 1;
      }
      
      if (actualAge < 18) {
        return res.status(400).json({ error: 'You must be at least 18 years old to become a tasker' });
      }

      // Update user record with onboarding data
      const updatedUser = await db
        .update(users)
        .set({
          profileImage,
          dateOfBirth,
          bankBsb,
          bankAccountNumber,
          bankAccountName,
          billingAddress,
          taskerOnboardingComplete: true,
          availableRoles: sql`array_append(${users.availableRoles}, 'tasker')`,
        })
        .where(eq(users.id, userId))
        .returning();

      if (!updatedUser.length) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({ 
        success: true, 
        message: 'Tasker onboarding completed successfully',
        user: updatedUser[0]
      });

    } catch (error) {
      console.error('Error completing tasker onboarding:', error);
      res.status(500).json({ error: 'Failed to complete tasker onboarding' });
    }
  });

  // Private messaging API endpoints
  app.get('/api/messages/threads', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }
      
      // Return empty array for now - implementing basic structure
      const threads: any[] = [];
      res.json(threads);
    } catch (error) {
      console.error('Error fetching message threads:', error);
      res.status(500).json({ error: 'Failed to fetch message threads' });
    }
  });

  app.get('/api/messages/:jobId/info', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const jobId = parseInt(req.params.jobId);

      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Get job details
      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Check if user is involved in this job (poster or assigned tasker)
      const isJobPoster = job.userId === userId;
      const isAssignedTasker = job.assignedTaskerId === userId;
      
      if (!isJobPoster && !isAssignedTasker) {
        return res.status(403).json({ error: 'Access denied' });
      }

      // Check if there's an active conversation
      const conversations = await dataStorage.getUserConversations(userId);
      const conversation = conversations.find(c => c.jobId === jobId);
      
      // Get user details for poster and tasker
      const poster = await dataStorage.getUser(job.userId);
      const tasker = job.assignedTaskerId ? await dataStorage.getUser(job.assignedTaskerId) : null;

      // Allow chat access for accepted/assigned jobs and completed jobs with existing conversations
      const canSendMessages = (job.status === 'accepted' || 
                               job.status === 'assigned' || 
                               job.status === 'in_progress' || 
                               job.status === 'completed' || 
                               job.status === 'completed_by_tasker') && !!conversation;

      res.json({
        jobId,
        jobTitle: job.title,
        jobStatus: job.status,
        posterId: job.userId,
        taskerId: job.assignedTaskerId,
        posterName: poster ? `${poster.firstName} ${poster.lastName}`.trim() : 'Unknown',
        taskerName: tasker ? `${tasker.firstName} ${tasker.lastName}`.trim() : 'Unknown',
        posterImage: poster?.profileImage,
        taskerImage: tasker?.profileImage,
        canSendMessages,
        conversationId: conversation?.id
      });
    } catch (error) {
      console.error('Error fetching chat info:', error);
      res.status(500).json({ error: 'Failed to fetch chat info' });
    }
  });

  app.get('/api/messages/:jobId', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const jobId = parseInt(req.params.jobId);

      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Find the conversation for this job involving the current user
      const conversations = await dataStorage.getUserConversations(userId);
      const conversation = conversations.find(c => c.jobId === jobId);
      
      if (!conversation) {
        return res.json([]);
      }

      // Get messages for this conversation
      const messages = await dataStorage.getConversationMessages(conversation.id);
      
      // Format messages with sender information
      const formattedMessages = await Promise.all(messages.map(async (message: any) => {
        const sender = await dataStorage.getUser(message.senderId);
        return {
          id: message.id,
          senderId: message.senderId,
          content: message.content,
          messageType: message.messageType || 'text',
          imageUrl: message.imageUrl,
          imageName: message.imageName,
          createdAt: message.createdAt,
          sender: {
            id: sender?.id,
            firstName: sender?.firstName || 'Unknown',
            lastName: sender?.lastName || '',
            profileImage: sender?.profileImage
          }
        };
      }));

      res.json(formattedMessages);
    } catch (error) {
      console.error('Error fetching messages:', error);
      res.status(500).json({ error: 'Failed to fetch messages' });
    }
  });

  app.post('/api/messages/:jobId', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const jobId = parseInt(req.params.jobId);
      const { content, messageType = 'text', imageUrl, imageName } = req.body;

      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      if (!content?.trim() && messageType !== 'image') {
        return res.status(400).json({ error: 'Message content is required' });
      }

      // Find the conversation for this job involving the current user
      const conversations = await dataStorage.getUserConversations(userId);
      const conversation = conversations.find(c => c.jobId === jobId);
      
      if (!conversation) {
        return res.status(404).json({ error: 'No active conversation found for this job' });
      }

      // Send the message
      const message = await dataStorage.sendMessage({
        conversationId: conversation.id,
        senderId: userId,
        content: content?.trim() || (messageType === 'image' ? imageName || 'Image' : ''),
        messageType,
        imageUrl,
        imageName,
        attachments: []
      });

      // Send real-time notification to recipient
      const otherUserId = userId === conversation.posterId ? conversation.taskerId : conversation.posterId;
      const user = await dataStorage.getUser(userId);
      const job = await dataStorage.getJob(jobId);
      
      if (user && job) {
        try {
          const senderName = `${user.firstName} ${user.lastName}`.trim();
          await NotificationHelpers.messageSent(conversation, message, senderName, otherUserId);
        } catch (notificationError) {
          console.error('Error sending message notification:', notificationError);
        }
      }

      res.json(message);
    } catch (error) {
      console.error('Error sending message:', error);
      res.status(500).json({ error: 'Failed to send message' });
    }
  });

  // Enhanced notification API endpoints
  app.post('/api/notifications/unified/:notificationId/read', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const notificationId = req.params.notificationId;
      
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      await dataStorage.markUnifiedNotificationAsRead(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  app.post('/api/notifications/unified/:userId/read-all', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const authUserId = req.user?.id;
      
      if (!authUserId || authUserId !== userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      await dataStorage.markAllNotificationsAsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark notifications as read' });
    }
  });

  // New endpoint to mark notifications by type as read
  app.post('/api/notifications/mark-by-type-read', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const { types } = req.body;
      
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      if (!types || !Array.isArray(types)) {
        return res.status(400).json({ error: 'Types array is required' });
      }

      await dataStorage.markNotificationsByTypeAsRead(userId, types);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notifications by type as read:', error);
      res.status(500).json({ error: 'Failed to mark notifications as read' });
    }
  });

  app.delete('/api/notifications/unified/:notificationId', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const notificationId = req.params.notificationId;
      
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      await dataStorage.deleteUnifiedNotification(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting notification:', error);
      res.status(500).json({ error: 'Failed to delete notification' });
    }
  });

  app.delete('/api/notifications/unified/:userId/clear-all', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const authUserId = req.user?.id;
      
      if (!authUserId || authUserId !== userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      await dataStorage.clearAllNotifications(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error clearing all notifications:', error);
      res.status(500).json({ error: 'Failed to clear notifications' });
    }
  });

  app.post('/api/push/subscribe', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const { subscription } = req.body;
      
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Store push subscription for the user
      await dataStorage.storePushSubscription(userId, subscription);
      res.json({ success: true });
    } catch (error) {
      console.error('Error storing push subscription:', error);
      res.status(500).json({ error: 'Failed to store push subscription' });
    }
  });

  // Notification API endpoints for proposal alerts
  app.get('/api/notifications/proposals', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Return empty notifications for now
      res.json({
        notifications: [],
        unreadCount: 0
      });
    } catch (error) {
      console.error('Error fetching proposal notifications:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  app.post('/api/notifications/:id/read', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  app.post('/api/notifications/mark-all-read', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark notifications as read' });
    }
  });

  // Enhanced proposal tracking endpoints
  app.get('/api/jobs/with-proposals/:userId', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (!userId || isNaN(userId)) {
        return res.status(400).json({ error: 'Invalid user ID' });
      }
      const jobsWithProposals = await dataStorage.getJobsWithProposals(userId);
      res.json(jobsWithProposals);
    } catch (error) {
      console.error('Error fetching jobs with proposals:', error);
      res.status(500).json({ error: 'Failed to fetch jobs with proposals' });
    }
  });

  app.get('/api/proposals/stats/:userId', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const stats = await dataStorage.getProposalStats(userId);
      res.json(stats);
    } catch (error) {
      console.error('Error fetching proposal stats:', error);
      res.status(500).json({ error: 'Failed to fetch proposal stats' });
    }
  });

  app.post('/api/proposals/:proposalId/mark-viewed', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.proposalId);
      await dataStorage.markProposalAsViewed(proposalId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking proposal as viewed:', error);
      res.status(500).json({ error: 'Failed to mark proposal as viewed' });
    }
  });

  app.post('/api/proposals/:proposalId/accept', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.proposalId);
      const { message } = req.body;
      
      const proposal = await dataStorage.acceptProposal(proposalId, (req.user as any).id);
      
      // Send comprehensive notifications to tasker
      if (proposal) {
        const jobData = await dataStorage.getJob(proposal.jobId);
        const posterUser = await dataStorage.getUser((req.user as any).id);
        const taskerUser = await dataStorage.getUser(proposal.userId);
        
        const posterName = posterUser ? `${posterUser.firstName} ${posterUser.lastName}`.trim() : 'Job poster';
        
        console.log(`✅ Creating proposal acceptance notifications for tasker ${proposal.userId}`);
        
        // Create unified notification for tasker (proposal accepted)
        const acceptNotificationId = `proposal_accepted_${proposal.id}_${proposal.userId}_${Date.now()}`;
        await dataStorage.createUnifiedNotification({
          id: acceptNotificationId,
          userId: proposal.userId,
          type: 'proposal_accepted',
          title: 'Proposal Accepted!',
          message: `Congratulations! ${posterName} accepted your proposal for "${jobData?.title}" at $${(proposal.proposedPrice / 100).toFixed(2)}`,
          actionUrl: `/job/${proposal.jobId}`,
          senderId: (req.user as any).id,
          senderName: posterName,
          senderAvatar: posterUser?.avatar || null,
          messagePreview: message || null,
          jobId: proposal.jobId,
          jobTitle: jobData?.title || null,
          proposalId: proposal.id,
          taskerName: null,
          taskerAvatar: null,
          amount: proposal.proposedPrice,
          paymentType: 'proposal_acceptance',
          completedBy: null,
          metadata: JSON.stringify({
            acceptanceMessage: message,
            proposedPrice: proposal.proposedPrice,
            jobCategory: jobData?.category
          }),
          createdAt: new Date(),
          read: false,
          deleted: false,
          pushSent: false
        });

        // Create job assignment notification for tasker
        const assignNotificationId = `job_assigned_${proposal.jobId}_${proposal.userId}_${Date.now()}`;
        await dataStorage.createUnifiedNotification({
          id: assignNotificationId,
          userId: proposal.userId,
          type: 'job_assigned',
          title: 'Job Assigned to You',
          message: `You have been assigned to "${jobData?.title}". Time to get started!`,
          actionUrl: `/job/${proposal.jobId}`,
          senderId: (req.user as any).id,
          senderName: posterName,
          senderAvatar: posterUser?.avatar || null,
          messagePreview: null,
          jobId: proposal.jobId,
          jobTitle: jobData?.title || null,
          proposalId: proposal.id,
          taskerName: null,
          taskerAvatar: null,
          amount: proposal.proposedPrice,
          paymentType: null,
          completedBy: null,
          metadata: JSON.stringify({
            assignmentDate: new Date().toISOString(),
            jobCategory: jobData?.category,
            jobLocation: jobData?.location
          }),
          createdAt: new Date(),
          read: false,
          deleted: false,
          pushSent: false
        });

        // Send real-time WebSocket notification
        broadcastToUser(proposal.userId, {
          type: 'proposal_accepted',
          proposalId: proposal.id,
          jobId: proposal.jobId,
          jobTitle: jobData?.title,
          posterName: posterName,
          amount: proposal.proposedPrice,
          message: message || 'Your proposal has been accepted!'
        });

        // Send SMS notification to tasker
        if (taskerUser?.phone) {
          try {
            const { smsService } = await import('./services/sms-service');
            await smsService.sendSMS(
              taskerUser.phone,
              `🎉 PROPOSAL ACCEPTED! ${posterName} accepted your proposal for "${jobData?.title}" at $${(proposal.proposedPrice / 100).toFixed(2)}. Start the work: https://mijobs.com.au/job/${proposal.jobId}`
            );
            console.log(`📱 SMS sent to tasker: ${taskerUser.phone}`);
          } catch (smsError) {
            console.error('Failed to send SMS to tasker:', smsError);
          }
        }

        // Send push notification to tasker
        try {
          const { pushNotificationService } = await import('./push-notifications');
          await pushNotificationService.sendNotification(proposal.userId, {
            title: 'Proposal Accepted!',
            body: `${posterName} accepted your proposal for "${jobData?.title}"`,
            data: {
              type: 'proposal_accepted',
              jobId: proposal.jobId.toString(),
              proposalId: proposal.id.toString(),
              actionUrl: `/job/${proposal.jobId}`
            }
          });
          console.log(`🔔 Push notification sent to tasker ${proposal.userId}`);
        } catch (pushError) {
          console.error('Failed to send push notification to tasker:', pushError);
        }
      }
      
      res.json(proposal);
    } catch (error) {
      console.error('Error accepting proposal:', error);
      res.status(500).json({ error: 'Failed to accept proposal' });
    }
  });

  app.post('/api/proposals/:proposalId/reject', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.proposalId);
      const { message } = req.body;
      
      const proposal = await dataStorage.rejectProposal(proposalId, (req.user as any).id);
      
      // Broadcast notification to tasker
      if (proposal) {
        broadcastToUser(proposal.userId, {
          type: 'proposal_rejected',
          proposalId: proposal.id,
          jobId: proposal.jobId,
          message: message || 'Your proposal has been rejected.'
        });
      }
      
      res.json(proposal);
    } catch (error) {
      console.error('Error rejecting proposal:', error);
      res.status(500).json({ error: 'Failed to reject proposal' });
    }
  });

  app.post('/api/proposals/:proposalId/negotiate', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.proposalId);
      const { jobId, taskerId, currentPrice, counterOffer, message } = req.body;
      const posterId = (req.user as any).id;
      
      // Get job and proposal details
      const proposal = await dataStorage.getProposal(proposalId);
      const job = await dataStorage.getJob(jobId);
      const poster = await dataStorage.getUser(posterId);
      
      if (!proposal || !job) {
        return res.status(404).json({ error: 'Proposal or job not found' });
      }
      
      if (job.userId !== posterId) {
        return res.status(403).json({ error: 'Only job owner can negotiate' });
      }
      
      // Store negotiation in database
      await dataStorage.createNegotiation({
        proposalId,
        jobId,
        fromUserId: posterId,
        toUserId: taskerId,
        originalPrice: currentPrice,
        counterOffer,
        message: message || null,
        status: 'pending'
      });
      
      // Create negotiation notification using unified notification system
      const notificationId = `negotiate_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      await dataStorage.createUnifiedNotification({
        id: notificationId,
        userId: taskerId,
        type: 'negotiation_request',
        title: 'Price Negotiation Request',
        message: `${poster?.firstName || 'Job poster'} wants to negotiate the price for "${job.title}". Current offer: $${currentPrice}, Counter offer: $${counterOffer}${message ? `. Message: "${message}"` : ''}`,
        relatedId: jobId.toString(),
        metadata: {
          jobId,
          proposalId,
          currentPrice,
          counterOffer,
          posterName: `${poster?.firstName || ''} ${poster?.lastName || ''}`.trim() || 'Job Poster',
          negotiationMessage: message
        },
        createdAt: new Date(),
        read: false
      });
      
      // Broadcast real-time notification to tasker
      broadcastToUser(taskerId, {
        type: 'negotiation_request',
        proposalId: proposalId,
        jobId: jobId,
        currentPrice: currentPrice,
        counterOffer: counterOffer,
        message: `Price negotiation: $${currentPrice} → $${counterOffer} for "${job.title}"`
      });
      
      res.json({ success: true, message: 'Negotiation request sent with counter offer' });
    } catch (error) {
      console.error('Error sending negotiation request:', error);
      res.status(500).json({ error: 'Failed to send negotiation request' });
    }
  });

  // Get negotiations for a proposal
  app.get("/api/proposals/:id/negotiations", isAuthenticated, async (req: any, res) => {
    try {
      const proposalId = parseInt(req.params.id);
      const negotiations = await dataStorage.getNegotiationsForProposal(proposalId);
      res.json(negotiations);
    } catch (error) {
      console.error('Error fetching negotiations:', error);
      res.status(500).json({ error: 'Failed to fetch negotiations' });
    }
  });

  // Counter-negotiate (tasker responds to poster's offer)
  app.post("/api/proposals/:id/counter-negotiate", isAuthenticated, async (req: any, res) => {
    try {
      const proposalId = parseInt(req.params.id);
      const { jobId, posterId, currentPrice, counterOffer, message } = req.body;
      const taskerId = (req.user as any).id;

      // Store counter-negotiation
      await dataStorage.createNegotiation({
        proposalId,
        jobId,
        fromUserId: taskerId,
        toUserId: posterId,
        originalPrice: currentPrice,
        counterOffer,
        message: message || null,
        status: 'pending'
      });

      // Get tasker details for notification
      const tasker = await dataStorage.getUser(taskerId);
      const job = await dataStorage.getJob(jobId);

      // Create notification for the poster
      const notificationId = `counter_negotiate_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      await dataStorage.createUnifiedNotification({
        id: notificationId,
        userId: posterId,
        type: 'counter_negotiation',
        title: 'Counter Offer Received',
        message: `${tasker?.firstName || 'Tasker'} sent a counter offer of $${counterOffer} for "${job?.title}". Previous offer: $${currentPrice}${message ? `. Message: "${message}"` : ''}`,
        relatedId: jobId.toString(),
        metadata: {
          jobId,
          proposalId,
          currentPrice,
          counterOffer,
          taskerName: `${tasker?.firstName || ''} ${tasker?.lastName || ''}`.trim() || 'Tasker',
          negotiationMessage: message
        },
        createdAt: new Date(),
        read: false
      });

      // Broadcast real-time notification to poster
      broadcastToUser(posterId, {
        type: 'counter_negotiation',
        proposalId: proposalId,
        jobId: jobId,
        currentPrice: currentPrice,
        counterOffer: counterOffer,
        message: `Counter offer: $${currentPrice} → $${counterOffer} for "${job?.title}"`
      });

      res.json({ success: true, message: 'Counter offer sent successfully' });
    } catch (error) {
      console.error('Error in counter negotiation:', error);
      res.status(500).json({ error: 'Failed to send counter offer' });
    }
  });

  // Accept Negotiation Route (FIXED: Now includes payment processing)
  app.post('/api/proposals/:id/accept-negotiation', isAuthenticated, async (req, res) => {
    try {
      const proposalId = parseInt(req.params.id);
      const userId = req.user?.id;
      const { negotiationId, finalPrice, paymentMethodId } = req.body;

      // Null safety guard for user ID
      if (!userId) {
        console.log('Null safety guard triggered: accept negotiation endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }

      // CRITICAL: Require payment method for negotiation acceptance
      if (!paymentMethodId) {
        return res.status(400).json({ 
          error: 'Payment method required', 
          requiresPayment: true,
          message: 'Please provide payment details to accept this negotiation'
        });
      }

      // Get the negotiation details
      const negotiations = await dataStorage.getNegotiationsForProposal(proposalId);
      const negotiation = negotiations.find(n => n.id === negotiationId);
      
      if (!negotiation) {
        return res.status(404).json({ error: 'Negotiation not found' });
      }

      // Get proposal and job details
      const proposal = await dataStorage.getProposal(proposalId);
      const job = await dataStorage.getJob(proposal?.jobId);
      
      if (!job || !proposal) {
        return res.status(404).json({ error: 'Job or proposal not found' });
      }

      // Verify ownership
      if (job.userId !== userId) {
        return res.status(403).json({ error: 'Unauthorized to accept this negotiation' });
      }

      // Calculate payment amounts
      const agreedAmount = finalPrice;
      const platformFee = Math.round(agreedAmount * 0.12);
      const taskerEarnings = agreedAmount - platformFee;

      // **CRITICAL FIX: ADD STRIPE PAYMENT PROCESSING**
      let paymentIntent = null;
      try {
        console.log(`💳 Processing payment for negotiation acceptance - Amount: $${agreedAmount}, Job: ${job.title}`);
        
        // Get tasker's Stripe account to determine payment flow
        const taskerStripeAccount = await dataStorage.getStripeAccountByUserId(proposal.userId);
        
        if (taskerStripeAccount && taskerStripeAccount.chargesEnabled) {
          // Tasker has verified Stripe Connect account - create payment with automatic transfer
          paymentIntent = await stripe.paymentIntents.create({
            amount: agreedAmount * 100, // Convert to cents
            currency: 'aud',
            payment_method: paymentMethodId,
            confirmation_method: 'manual',
            confirm: true,
            capture_method: 'manual',
            transfer_data: {
              destination: taskerStripeAccount.stripeAccountId,
              amount: taskerEarnings * 100
            },
            transfer_group: `job_${job.id}_negotiation_${negotiationId}`,
            metadata: {
              jobId: job.id.toString(),
              proposalId: proposalId.toString(),
              negotiationId: negotiationId.toString(),
              posterId: userId.toString(),
              taskerId: proposal.userId.toString(),
              platformFee: (platformFee * 100).toString(),
              type: 'negotiation_acceptance'
            }
          });
        } else {
          // Tasker doesn't have Stripe Connect - hold payment for manual processing
          paymentIntent = await stripe.paymentIntents.create({
            amount: agreedAmount * 100,
            currency: 'aud',
            payment_method: paymentMethodId,
            confirmation_method: 'manual',
            confirm: true,
            capture_method: 'manual',
            transfer_group: `job_${job.id}_negotiation_${negotiationId}`,
            metadata: {
              jobId: job.id.toString(),
              proposalId: proposalId.toString(),
              negotiationId: negotiationId.toString(),
              posterId: userId.toString(),
              taskerId: proposal.userId.toString(),
              platformFee: (platformFee * 100).toString(),
              type: 'negotiation_acceptance',
              requiresManualTransfer: 'true'
            }
          });
        }

        console.log(`💳 Payment Intent created for negotiation: ${paymentIntent.id}`);
        console.log(`   Amount: $${agreedAmount} AUD`);
        console.log(`   Platform Fee: $${platformFee} AUD`);
        console.log(`   Job: ${job.title} (#${job.id})`);

      } catch (stripeError: any) {
        console.error('Stripe payment error during negotiation acceptance:', stripeError);
        
        if (stripeError.type === 'StripeCardError') {
          return res.status(400).json({ 
            error: 'Payment failed. Please try using a different payment method.',
            paymentError: true,
            stripeError: stripeError.message
          });
        }
        
        return res.status(500).json({ 
          error: 'Payment processing failed. Please try again.',
          paymentError: true
        });
      }

      // Update the proposal with the agreed price and accepted status
      await dataStorage.updateProposal(proposalId, {
        proposedPrice: finalPrice * 100, // Convert to cents
        status: 'accepted'
      });

      // Mark negotiation as accepted
      await dataStorage.updateNegotiation(negotiationId, {
        status: 'accepted'
      });

      // Update job with assignment and payment details
      await dataStorage.updateJob(job.id, {
        assignedTaskerId: proposal.userId,
        status: 'accepted',
        finalPrice: finalPrice * 100, // Convert to cents
        platformFee: platformFee * 100,
        taskerEarnings: taskerEarnings * 100,
        stripePaymentIntentId: paymentIntent?.id || null,
        stripeTransferGroup: `job_${job.id}_negotiation_${negotiationId}`,
        paymentStatus: paymentIntent ? (paymentIntent.status === 'succeeded' ? 'payment_held' : 'payment_pending') : 'pending'
      });

      // Create notification for tasker
      await dataStorage.createNotification({
        userId: proposal.userId,
        type: 'negotiation_accepted',
        title: 'Counter Offer Accepted - Payment Secured!',
        message: `Your counter offer of $${finalPrice} for "${job.title}" has been accepted and payment is secured. You can now start working!`,
        data: JSON.stringify({ 
          jobId: job.id, 
          proposalId: proposal.id, 
          agreedPrice: finalPrice,
          paymentSecured: true
        }),
      });

      // Create private conversation if it doesn't exist
      const existingConversation = await dataStorage.getConversation(job.id, job.userId, proposal.userId);
      if (!existingConversation) {
        await dataStorage.createConversation({
          jobId: job.id,
          posterId: job.userId,
          taskerId: proposal.userId,
          status: 'active'
        });
      }

      // Send real-time notification via WebSocket
      const taskerConnection = connectedUsers.get(proposal.userId);
      if (taskerConnection && taskerConnection.readyState === WebSocket.OPEN) {
        taskerConnection.send(JSON.stringify({
          type: 'negotiation_accepted',
          data: {
            jobId: job.id,
            jobTitle: job.title,
            proposalId: proposal.id,
            agreedPrice: finalPrice,
            paymentSecured: true,
            message: 'Your counter offer has been accepted and payment is secured!'
          }
        }));
      }

      res.json({ 
        success: true, 
        message: 'Counter offer accepted and payment secured successfully',
        jobAssigned: true,
        agreedPrice: finalPrice,
        paymentStatus: paymentIntent?.status || 'pending',
        paymentSecured: paymentIntent ? paymentIntent.status === 'succeeded' : false,
        redirectTo: '/dashboard/poster'
      });
      
    } catch (error) {
      console.error('Error accepting negotiation:', error);
      res.status(500).json({ error: 'Failed to accept negotiation' });
    }
  });

  // Enhanced tasker proposal tracking
  app.get('/api/proposals/my-proposals-enhanced/:userId', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const proposals = await dataStorage.getTaskerProposalsWithStatus(userId);
      res.json(proposals);
    } catch (error) {
      console.error('Error fetching enhanced proposals:', error);
      res.status(500).json({ error: 'Failed to fetch proposals' });
    }
  });

  // Get accepted proposal for a specific job
  app.get('/api/proposals/job/:jobId/accepted', isAuthenticated, async (req, res) => {
    try {
      const jobId = parseInt(req.params.jobId);
      const userId = (req.user as any).id;

      // Verify the user is the job poster
      const job = await dataStorage.getJob(jobId);
      if (!job || job.userId !== userId) {
        return res.status(403).json({ error: 'Access denied' });
      }

      // Get the accepted proposal
      const [acceptedProposal] = await db
        .select({
          id: proposals.id,
          proposedPrice: proposals.proposedPrice,
          message: proposals.message,
          timeline: proposals.timeline,
          userId: proposals.userId,
          jobId: proposals.jobId,
          status: proposals.status,
          createdAt: proposals.createdAt,
          taskerName: sql<string>`CONCAT(${users.firstName}, ' ', ${users.lastName})`,
          taskerEmail: users.email
        })
        .from(proposals)
        .innerJoin(users, eq(proposals.userId, users.id))
        .where(
          and(
            eq(proposals.jobId, jobId),
            eq(proposals.status, 'accepted')
          )
        );

      if (!acceptedProposal) {
        return res.status(404).json({ error: 'No accepted proposal found for this job' });
      }

      res.json(acceptedProposal);
    } catch (error) {
      console.error('Error fetching accepted proposal:', error);
      res.status(500).json({ error: 'Failed to fetch accepted proposal' });
    }
  });

  // Unified notification routes
  app.get('/api/notifications/unified/:userId', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const notifications = await dataStorage.getUnifiedNotifications(userId);
      res.json({ notifications });
    } catch (error) {
      console.error('Error fetching unified notifications:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  app.post('/api/notifications/unified/:notificationId/read', isAuthenticated, async (req, res) => {
    try {
      const notificationId = req.params.notificationId;
      await dataStorage.markUnifiedNotificationAsRead(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking unified notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  app.post('/api/notifications/unified/:userId/read-all', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      await dataStorage.markAllUnifiedNotificationsAsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all unified notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark all notifications as read' });
    }
  });

  app.delete('/api/notifications/unified/:notificationId', isAuthenticated, async (req, res) => {
    try {
      const notificationId = req.params.notificationId;
      await dataStorage.deleteUnifiedNotification(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting unified notification:', error);
      res.status(500).json({ error: 'Failed to delete notification' });
    }
  });

  app.delete('/api/notifications/unified/:userId/clear-all', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      await dataStorage.clearAllUnifiedNotifications(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error clearing all unified notifications:', error);
      res.status(500).json({ error: 'Failed to clear all notifications' });
    }
  });

  // Stripe webhook endpoint for payment processing
  app.post('/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig = req.headers['stripe-signature'] as string;
    
    let event;
    
    try {
      // Verify webhook signature for security
      if (process.env.STRIPE_WEBHOOK_SECRET && sig) {
        event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
        console.log('🔐 Verified Stripe webhook:', sig.substring(0, 20) + '...');
      } else {
        // For demo/test, process without signature verification
        try {
          if (Buffer.isBuffer(req.body)) {
            event = JSON.parse(req.body.toString());
          } else if (typeof req.body === 'string') {
            event = JSON.parse(req.body);
          } else {
            event = req.body;
          }
        } catch (parseError) {
          console.error('❌ Webhook JSON parse error:', parseError.message);
          return res.status(400).send(`Webhook Error: Invalid JSON format`);
        }
      }
      
      console.log('🔔 Stripe webhook received:', event.type, 'at', new Date().toISOString());
      
      // Handle payment intent succeeded
      if (event.type === 'payment_intent.succeeded') {
        const paymentIntent = event.data.object;
        
        console.log('💳 Payment succeeded:', {
          id: paymentIntent.id,
          amount: paymentIntent.amount,
          currency: paymentIntent.currency,
          metadata: paymentIntent.metadata
        });
        
        // Update job status and send invoice
        if (paymentIntent.metadata.jobId) {
          const jobId = parseInt(paymentIntent.metadata.jobId);
          
          // Update job payment status
          await db.update(jobs)
            .set({
              paymentStatus: 'completed',
              status: 'paid',
              completedAt: new Date()
            })
            .where(eq(jobs.id, jobId));
          
          // Get job and poster details for invoice
          const [job] = await db.select()
            .from(jobs)
            .innerJoin(users, eq(jobs.userId, users.id))
            .where(eq(jobs.id, jobId))
            .limit(1);
          
          if (job && job.users.email) {
            try {
              console.log('📧 Generating invoice for payment:', paymentIntent.id, 'to:', job.users.email);
              await generateAndSendInvoice({
                jobId: jobId,
                jobTitle: job.jobs.title,
                amount: paymentIntent.amount / 100, // Convert from cents
                currency: paymentIntent.currency.toUpperCase(),
                paymentIntentId: paymentIntent.id,
                posterEmail: job.users.email,
                posterName: `${job.users.firstName || ''} ${job.users.lastName || ''}`.trim() || job.users.email,
                platformFee: paymentIntent.metadata.platformFee ? parseInt(paymentIntent.metadata.platformFee) / 100 : 0,
                taskerEarnings: paymentIntent.metadata.taskerEarnings ? parseInt(paymentIntent.metadata.taskerEarnings) / 100 : 0
              });
              console.log('✅ Invoice sent successfully for payment:', paymentIntent.id);
            } catch (invoiceError) {
              console.error('❌ Invoice generation failed for payment:', paymentIntent.id, invoiceError);
            }
          } else {
            console.error('❌ Cannot send invoice - missing job data or email for payment:', paymentIntent.id);
          }
          
          console.log('✅ Job payment completed and invoice sent for job:', jobId);
        }
      }
      
      // Handle payment intent failed
      if (event.type === 'payment_intent.payment_failed') {
        const paymentIntent = event.data.object;
        
        console.log('❌ Payment failed:', {
          id: paymentIntent.id,
          metadata: paymentIntent.metadata
        });
        
        if (paymentIntent.metadata.jobId) {
          const jobId = parseInt(paymentIntent.metadata.jobId);
          
          // Update job payment status
          await db.update(jobs)
            .set({
              paymentStatus: 'failed'
            })
            .where(eq(jobs.id, jobId));
        }
      }

      // Handle Connect account updates
      if (event.type === 'account.updated') {
        const account = event.data.object;
        console.log('🔗 Connect account updated:', {
          id: account.id,
          charges_enabled: account.charges_enabled,
          details_submitted: account.details_submitted
        });
        
        // Update our database record for the Connect account
        try {
          await db.update(stripeAccounts)
            .set({
              chargesEnabled: account.charges_enabled,
              detailsSubmitted: account.details_submitted,
              updatedAt: new Date()
            })
            .where(eq(stripeAccounts.stripeAccountId, account.id));
          
          console.log('✅ Connect account status updated in database for:', account.id);
          
          // If account is now enabled, check for pending jobs that need payment processing
          if (account.charges_enabled) {
            console.log('🎯 Connect account now enabled for charges:', account.id);
          }
        } catch (error) {
          console.error('❌ Failed to update Connect account status:', error);
        }
      }

      // Handle successful transfers to Connect accounts
      if (event.type === 'transfer.created') {
        const transfer = event.data.object;
        console.log('💸 Transfer created to Connect account:', {
          id: transfer.id,
          amount: transfer.amount,
          destination: transfer.destination,
          metadata: transfer.metadata
        });
        
        // Log successful transfer for tracking
        if (transfer.metadata?.jobId) {
          console.log('✅ Payment transferred to tasker for job:', transfer.metadata.jobId);
        }
      }

      // Handle application fee collection
      if (event.type === 'application_fee.created') {
        const applicationFee = event.data.object;
        console.log('💰 Platform fee collected:', {
          id: applicationFee.id,
          amount: applicationFee.amount,
          originating_transaction: applicationFee.originating_transaction
        });
      }
      
      res.json({ received: true });
    } catch (err) {
      console.error('Webhook signature verification failed:', err);
      res.status(400).send(`Webhook Error: ${err}`);
    }
  });

  // Payment confirmation endpoint - No auth required for webhook simulation
  app.post('/api/payments/confirm', async (req: any, res) => {
    try {
      const { paymentIntentId, jobId } = req.body;

      console.log('🎯 Payment confirmation request:', { paymentIntentId, jobId });

      if (!paymentIntentId || !jobId) {
        return res.status(400).json({ error: 'Payment intent ID and job ID are required' });
      }

      // Verify payment intent with Stripe
      let paymentIntent;
      try {
        paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
        console.log('✅ Retrieved payment intent:', {
          id: paymentIntent.id,
          status: paymentIntent.status,
          amount: paymentIntent.amount,
          metadata: paymentIntent.metadata
        });
      } catch (stripeError: any) {
        console.error('❌ Stripe retrieval error:', stripeError);
        return res.status(400).json({ 
          error: 'Invalid payment intent ID',
          details: stripeError.message 
        });
      }
      
      if (paymentIntent.status === 'succeeded') {
        // Update job status
        await db.update(jobs)
          .set({
            paymentStatus: 'completed',
            status: 'paid',
            completedAt: new Date()
          })
          .where(eq(jobs.id, jobId));

        // Simulate webhook processing for demo account
        // In production, this would be handled by actual Stripe webhooks
        const webhookEvent = {
          type: 'payment_intent.succeeded',
          data: {
            object: paymentIntent
          }
        };

        console.log('🎯 Manual payment confirmation for demo account:', {
          paymentIntentId,
          jobId,
          amount: paymentIntent.amount,
          status: paymentIntent.status
        });

        // Process the simulated webhook
        if (paymentIntent.metadata.jobId) {
          const jobIdFromMetadata = parseInt(paymentIntent.metadata.jobId);
          
          // Get job and poster details for invoice
          const [job] = await db.select()
            .from(jobs)
            .innerJoin(users, eq(jobs.userId, users.id))
            .where(eq(jobs.id, jobIdFromMetadata))
            .limit(1);
          
          if (job && job.users.email) {
            // Generate and send invoice
            try {
              console.log('📧 Attempting to send invoice to:', job.users.email);
              await generateAndSendInvoice({
                jobId: jobIdFromMetadata,
                jobTitle: job.jobs.title,
                amount: (job.jobs.platformFee + job.jobs.taskerEarnings) / 100, // Use database values
                currency: paymentIntent.currency.toUpperCase(),
                paymentIntentId: paymentIntent.id,
                posterEmail: job.users.email,
                posterName: `${job.users.firstName || ''} ${job.users.lastName || ''}`.trim() || job.users.email,
                platformFee: job.jobs.platformFee / 100, // Use database platform fee
                taskerEarnings: job.jobs.taskerEarnings / 100 // Use database tasker earnings
              });
              console.log('✅ Invoice sent successfully');
            } catch (invoiceError) {
              console.error('❌ Failed to send invoice:', invoiceError);
              // Don't fail the payment confirmation, just log the error
            }
          } else {
            console.error('❌ Cannot send invoice - missing job or email data:', {
              hasJob: !!job,
              hasEmail: job?.users?.email
            });
          }
        }

        res.json({ 
          success: true, 
          status: 'confirmed',
          paymentIntent: {
            id: paymentIntent.id,
            status: paymentIntent.status,
            amount: paymentIntent.amount
          }
        });
      } else {
        res.json({ 
          success: false, 
          status: paymentIntent.status,
          message: 'Payment not yet completed'
        });
      }
    } catch (error) {
      console.error('Payment confirmation error:', error);
      res.status(500).json({ error: 'Failed to confirm payment' });
    }
  });

  // SMS Testing Endpoints
  app.post('/api/sms/test', isAuthenticated, async (req: any, res) => {
    try {
      const { phoneNumber } = req.body;
      const userId = req.user?.id;
      
      if (!phoneNumber) {
        return res.status(400).json({ error: 'Phone number is required' });
      }
      
      // Test SMS sending
      const success = await smsService.testSMS(phoneNumber);
      
      if (success) {
        console.log(`✅ Test SMS sent successfully to ${phoneNumber} for user ${userId}`);
        res.json({ 
          success: true, 
          message: 'Test SMS sent successfully! Check your phone.' 
        });
      } else {
        console.log(`❌ Test SMS failed for ${phoneNumber} for user ${userId}`);
        res.status(500).json({ 
          success: false, 
          message: 'Failed to send test SMS. Please check your phone number and try again.' 
        });
      }
    } catch (error) {
      console.error('SMS test error:', error);
      res.status(500).json({ 
        success: false, 
        message: 'SMS test failed due to server error' 
      });
    }
  });

  app.get('/api/sms/status', isAuthenticated, async (req, res) => {
    try {
      const hasTwilioCredentials = !!(
        process.env.TWILIO_ACCOUNT_SID && 
        process.env.TWILIO_AUTH_TOKEN && 
        process.env.TWILIO_PHONE_NUMBER
      );
      
      res.json({
        smsEnabled: hasTwilioCredentials,
        twilioConfigured: hasTwilioCredentials,
        message: hasTwilioCredentials ? 
          'SMS notifications are available' : 
          'SMS requires Twilio configuration'
      });
    } catch (error) {
      console.error('SMS status check error:', error);
      res.status(500).json({ error: 'Failed to check SMS status' });
    }
  });

  // Invoice generation function
  async function generateAndSendInvoice({
    jobId,
    jobTitle,
    amount,
    currency,
    paymentIntentId,
    posterEmail,
    posterName,
    platformFee,
    taskerEarnings
  }: {
    jobId: number;
    jobTitle: string;
    amount: number;
    currency: string;
    paymentIntentId: string;
    posterEmail: string;
    posterName: string;
    platformFee: number;
    taskerEarnings: number;
  }) {
    console.log('📧 Starting invoice generation:', {
      jobId,
      jobTitle,
      amount,
      posterEmail,
      paymentIntentId
    });

    try {
      const invoiceDate = new Date().toLocaleDateString('en-AU');
      const invoiceNumber = `INV-${jobId}-${Date.now()}`;
      
      const invoiceHtml = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>Invoice - ${invoiceNumber}</title>
          <style>
            body { font-family: Arial, sans-serif; margin: 0; padding: 20px; background-color: #f5f5f5; }
            .invoice { max-width: 800px; margin: 0 auto; background: white; padding: 40px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
            .header { border-bottom: 2px solid #3b82f6; padding-bottom: 20px; margin-bottom: 30px; }
            .company-name { font-size: 32px; font-weight: bold; color: #1e40af; margin-bottom: 5px; }
            .company-tagline { color: #6b7280; font-size: 16px; }
            .invoice-details { display: flex; justify-content: space-between; margin-bottom: 30px; }
            .invoice-number { font-size: 24px; font-weight: bold; color: #1e40af; }
            .bill-to { margin-bottom: 30px; }
            .bill-to h3 { color: #374151; margin-bottom: 10px; }
            .service-details { background: #f8fafc; padding: 20px; border-radius: 6px; margin-bottom: 30px; }
            .amount-table { width: 100%; border-collapse: collapse; margin-bottom: 30px; }
            .amount-table th, .amount-table td { padding: 12px; text-align: left; border-bottom: 1px solid #e5e7eb; }
            .amount-table th { background: #f9fafb; font-weight: 600; color: #374151; }
            .total-row { font-weight: bold; font-size: 18px; background: #3b82f6; color: white; }
            .payment-info { background: #ecfdf5; padding: 20px; border-radius: 6px; border-left: 4px solid #10b981; }
            .footer { text-align: center; margin-top: 40px; padding-top: 20px; border-top: 1px solid #e5e7eb; color: #6b7280; }
          </style>
        </head>
        <body>
          <div class="invoice">
            <div class="header">
              <div class="company-name">MiJobs</div>
              <div class="company-tagline">Professional Task Marketplace</div>
            </div>
            
            <div class="invoice-details">
              <div>
                <div class="invoice-number">Invoice ${invoiceNumber}</div>
                <div>Date: ${invoiceDate}</div>
              </div>
              <div>
                <strong>Payment ID:</strong><br>
                ${paymentIntentId}
              </div>
            </div>
            
            <div class="bill-to">
              <h3>Bill To:</h3>
              <div><strong>${posterName}</strong></div>
              <div>${posterEmail}</div>
            </div>
            
            <div class="service-details">
              <h3>Service Details</h3>
              <div><strong>Job:</strong> ${jobTitle}</div>
              <div><strong>Job ID:</strong> #${jobId}</div>
              <div><strong>Status:</strong> Completed & Paid</div>
            </div>
            
            <table class="amount-table">
              <thead>
                <tr>
                  <th>Description</th>
                  <th>Amount</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Task Completion Payment</td>
                  <td>${currency} $${(taskerEarnings / 100).toFixed(2)}</td>
                </tr>
                <tr>
                  <td>Platform Service Fee</td>
                  <td>${currency} $${(platformFee / 100).toFixed(2)}</td>
                </tr>
                <tr class="total-row">
                  <td><strong>Total Charged</strong></td>
                  <td><strong>${currency} $${(amount / 100).toFixed(2)}</strong></td>
                </tr>
              </tbody>
            </table>
            
            <div class="payment-info">
              <h3>Payment Information</h3>
              <div><strong>Payment Status:</strong> Successfully Processed</div>
              <div><strong>Payment Method:</strong> Credit Card</div>
              <div><strong>Tasker Earnings:</strong> ${currency} $${(taskerEarnings / 100).toFixed(2)}</div>
              <div><strong>Processing Date:</strong> ${invoiceDate}</div>
            </div>
            
            <div class="footer">
              <p>Thank you for using MiJobs!</p>
              <p>This is an automated invoice generated for your completed task.</p>
              <p>For support, contact us at smithdan35190@gmail.com</p>
            </div>
          </div>
        </body>
        </html>
      `;
      
      // Send invoice email using SendGrid directly
      const { MailService } = await import('@sendgrid/mail');
      const mailService = new MailService();
      mailService.setApiKey(process.env.SENDGRID_API_KEY!);
      
      const emailData = {
        to: posterEmail,
        from: {
          email: 'smithdan35190@gmail.com',
          name: 'MiJobs Team'
        },
        subject: `Invoice ${invoiceNumber} - Payment Confirmation for "${jobTitle}"`,
        html: invoiceHtml,
        text: `
Invoice ${invoiceNumber}
Date: ${invoiceDate}

Bill To: ${posterName} (${posterEmail})

Service: ${jobTitle}
Task Payment: ${currency} $${Math.round(amount - platformFee)}
Platform Fee: ${currency} $${Math.round(platformFee)}
Total Charged: ${currency} $${Math.round(amount)}

Payment Status: Successfully Processed
Payment ID: ${paymentIntentId}

Thank you for using MiJobs!
        `
      };
      
      console.log('📧 Sending payment invoice:', {
        to: posterEmail,
        subject: emailData.subject,
        amount: `${currency} $${Math.round(amount)}`
      });
      
      const emailResult = await mailService.send(emailData);
      console.log('✅ Payment invoice sent successfully to:', posterEmail);
    } catch (error) {
      console.error('❌ Failed to generate/send invoice:', error);
    }
  }

  // Create HTTP server with WebSocket support
  const server = createServer(app);

  // WebSocket configuration for real-time messaging
  const wss = new WebSocketServer({ server: server, path: '/ws' });
  
  // Global notification function
  (global as any).sendNotification = (userId: number, data: any) => {
    const userSocket = connectedUsers.get(userId);
    if (userSocket && userSocket.readyState === WebSocket.OPEN) {
      userSocket.send(JSON.stringify(data));
    }
  };
  
  wss.on('connection', (ws: WebSocket, req) => {
    console.log('🔌 New WebSocket connection established');
    
    // Handle incoming messages from clients
    ws.on('message', async (message) => {
      try {
        const data = JSON.parse(message.toString());
        console.log('📥 WebSocket message received:', data.type, data.userId ? `from user ${data.userId}` : '');
        
        // Handle authentication/connection
        if ((data.type === 'auth' || data.type === 'join') && data.userId) {
          (ws as any).userId = data.userId;
          connectedUsers.set(data.userId, ws);
          console.log(`✅ User ${data.userId} authenticated and connected via WebSocket`);
          console.log(`📊 Total connected users: ${connectedUsers.size}`);
          
          // Send connection confirmation
          ws.send(JSON.stringify({
            type: 'auth_success',
            message: 'Connected to real-time messaging system',
            userId: data.userId,
            timestamp: new Date().toISOString()
          }));
        }
        
        // Handle real-time messaging
        if (data.type === 'send_message' && data.conversationId && data.content) {
          try {
            // Store message in database
            const message = await dataStorage.sendMessage({
              conversationId: data.conversationId,
              senderId: data.userId,
              content: data.content,
              attachments: data.attachments || [],
              messageType: 'text'
            });

            // Get conversation details to find the recipient
            const conversations = await dataStorage.getUserConversations(data.userId);
            const conversation = conversations.find(c => c.id === data.conversationId);
            
            if (conversation) {
              const recipientId = data.userId === conversation.poster.id ? conversation.tasker.id : conversation.poster.id;
              
              // Get sender information
              const sender = await dataStorage.getUser(data.userId);
              const senderName = sender ? `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || sender.email : 'User';
              
              // Use NotificationHelpers to send proper notification with sound alert
              await NotificationHelpers.messageSent(conversation, message, senderName, recipientId);
              
              // Send confirmation to sender
              ws.send(JSON.stringify({
                type: 'message_sent',
                conversationId: data.conversationId,
                message: message,
                timestamp: new Date().toISOString()
              }));
              
              console.log(`💬 Message notification sent from ${senderName} to user ${recipientId}`);
            }
          } catch (error) {
            console.error('Error sending real-time message:', error);
            ws.send(JSON.stringify({
              type: 'error',
              message: 'Failed to send message',
              timestamp: new Date().toISOString()
            }));
          }
        }
      } catch (error) {
        console.error('Error processing WebSocket message:', error);
      }
    });

    // Handle WebSocket disconnect
    ws.on('close', () => {
      const userId = (ws as any).userId;
      if (userId) {
        connectedUsers.delete(userId);
        console.log(`🔌 User ${userId} disconnected from WebSocket`);
        console.log(`📊 Total connected users: ${connectedUsers.size}`);
      }
    });

    ws.on('error', (error) => {
      console.error('WebSocket error:', error);
    });
  });

  // Message notification routes
  app.get('/api/notifications/messages/:userId', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const notifications = await dataStorage.getMessageNotifications(userId);
      res.json({ notifications });
    } catch (error) {
      console.error('Error fetching message notifications:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  app.post('/api/notifications/messages/:notificationId/read', isAuthenticated, async (req: any, res) => {
    try {
      const notificationId = req.params.notificationId;
      await dataStorage.markMessageNotificationAsRead(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  app.delete('/api/notifications/messages/:notificationId', isAuthenticated, async (req: any, res) => {
    try {
      const notificationId = req.params.notificationId;
      await dataStorage.deleteMessageNotification(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting notification:', error);
      res.status(500).json({ error: 'Failed to delete notification' });
    }
  });

  app.post('/api/notifications/messages/:userId/read-all', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      await dataStorage.markAllMessageNotificationsAsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark all notifications as read' });
    }
  });

  app.delete('/api/notifications/messages/:userId/clear-all', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      await dataStorage.clearAllMessageNotifications(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error clearing all notifications:', error);
      res.status(500).json({ error: 'Failed to clear all notifications' });
    }
  });

  // Push subscription routes
  app.post('/api/push/subscribe', isAuthenticated, async (req: any, res) => {
    try {
      const { subscription, userId } = req.body;
      
      const pushSubscription = {
        userId,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth
      };
      
      await dataStorage.savePushSubscription(pushSubscription);
      res.json({ success: true });
    } catch (error) {
      console.error('Error saving push subscription:', error);
      res.status(500).json({ error: 'Failed to save push subscription' });
    }
  });

  app.delete('/api/push/unsubscribe', isAuthenticated, async (req: any, res) => {
    try {
      const { userId, endpoint } = req.body;
      await dataStorage.deletePushSubscription(userId, endpoint);
      res.json({ success: true });
    } catch (error) {
      console.error('Error removing push subscription:', error);
      res.status(500).json({ error: 'Failed to remove push subscription' });
    }
  });

  // Stripe Connect Express Routes
  
  // Create real Stripe Connect Express account for taskers
  app.post('/api/stripe/connect/create-account', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const user = await dataStorage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      console.log(`🔗 Creating real Stripe Connect account for user ${userId}`);
      console.log(`   User: ${user.firstName} ${user.lastName}`);
      console.log(`   Email: ${user.email}`);

      // Check if user already has a Stripe account
      const existingAccount = await db.select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.userId, userId))
        .limit(1);

      if (existingAccount.length > 0) {
        console.log(`✅ User already has Connect account: ${existingAccount[0].stripeAccountId}`);
        return res.json({ 
          accountId: existingAccount[0].stripeAccountId,
          onboardingComplete: existingAccount[0].onboardingComplete,
          chargesEnabled: existingAccount[0].chargesEnabled,
          payoutsEnabled: existingAccount[0].payoutsEnabled
        });
      }

      // Create Stripe Express account with pre-filled information
      const accountData: any = {
        type: 'express',
        country: 'AU',
        email: user.email,
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
        business_type: user.accountType === 'business' ? 'company' : 'individual',
        metadata: {
          userId: userId.toString(),
          platform: 'mijobs'
        }
      };

      // Pre-fill individual information if available
      if (user.firstName || user.lastName) {
        accountData.individual = {};
        if (user.firstName) accountData.individual.first_name = user.firstName;
        if (user.lastName) accountData.individual.last_name = user.lastName;
        if (user.email) accountData.individual.email = user.email;
        if (user.dateOfBirth) {
          const dob = new Date(user.dateOfBirth);
          accountData.individual.dob = {
            day: dob.getDate(),
            month: dob.getMonth() + 1,
            year: dob.getFullYear()
          };
        }
      }

      // Minimal account configuration to avoid URL validation issues
      // Business profile will be completed during Stripe onboarding flow

      // Add Australian-specific capabilities
      accountData.capabilities.au_becs_debit_payments = { requested: true };
      
      // Enhanced settings for Australian market
      accountData.settings = {
        payouts: {
          schedule: {
            interval: 'daily'
          }
        }
      };

      const account = await stripe.accounts.create(accountData);

      console.log(`✅ Real Stripe Connect account created: ${account.id}`);
      console.log(`   Charges enabled: ${account.charges_enabled}`);
      console.log(`   Payouts enabled: ${account.payouts_enabled}`);

      // Save account to database
      await db.insert(stripeAccounts).values({
        userId,
        stripeAccountId: account.id,
        accountStatus: account.charges_enabled ? 'active' : 'pending',
        onboardingComplete: account.details_submitted || false,
        chargesEnabled: account.charges_enabled || false,
        payoutsEnabled: account.payouts_enabled || false,
        email: user.email,
        businessType: user.accountType === 'business' ? 'company' : 'individual'
      });

      // Update user record with Connect account ID
      await db.update(users)
        .set({ 
          stripeConnectAccountId: account.id,
          stripeConnectAccountStatus: account.charges_enabled ? 'active' : 'pending',
          stripeConnectOnboardingComplete: account.details_submitted || false,
          stripeConnectChargesEnabled: account.charges_enabled || false,
          stripeConnectPayoutsEnabled: account.payouts_enabled || false
        })
        .where(eq(users.id, userId));

      console.log(`💾 Connect account saved to database for user ${userId}`);

      res.json({ 
        accountId: account.id,
        onboardingComplete: account.details_submitted || false,
        chargesEnabled: account.charges_enabled || false,
        payoutsEnabled: account.payouts_enabled || false,
        accountStatus: account.charges_enabled ? 'active' : 'pending'
      });

    } catch (error) {
      console.error('Error creating Stripe account:', error);
      res.status(500).json({ error: 'Failed to create Stripe account' });
    }
  });

  // Handle GET requests to onboarding endpoint (redirect to dashboard)
  app.get('/api/stripe/connect/onboarding', isAuthenticated, async (req: any, res) => {
    console.log('GET request to onboarding endpoint - redirecting to dashboard');
    res.redirect('/dashboard/tasker');
  });

  // Create OAuth authorization URL
  app.post('/api/stripe/connect/oauth-url', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      
      if (!process.env.STRIPE_CLIENT_ID) {
        console.error('STRIPE_CLIENT_ID environment variable not configured');
        return res.status(500).json({ 
          error: 'Stripe client ID not configured',
          details: 'Please ensure STRIPE_CLIENT_ID is set in environment variables'
        });
      }
      
      // Use the exact redirect URI format that should be configured in Stripe Dashboard
      const redirectUri = `${req.protocol}://${req.get('host')}/stripe/connect/oauth/callback`;
      
      // Validate redirect URI format
      console.log('=== STRIPE OAUTH CONFIGURATION ===');
      console.log('Generated Redirect URI:', redirectUri);
      console.log('Client ID:', process.env.STRIPE_CLIENT_ID ? 'Present' : 'Missing');
      console.log('Required Stripe Dashboard Configuration:');
      console.log('1. Go to your Stripe Connect app settings');
      console.log('2. Add this exact redirect URI:', redirectUri);
      console.log('3. Ensure the client ID matches your app');
      
      const oauthUrl = `https://connect.stripe.com/oauth/authorize?response_type=code&client_id=${process.env.STRIPE_CLIENT_ID}&scope=read_write&redirect_uri=${encodeURIComponent(redirectUri)}&state=${userId}`;
      
      console.log('Generated OAuth URL:', oauthUrl);
      
      res.json({ 
        url: oauthUrl,
        redirectUri: redirectUri,
        clientId: process.env.STRIPE_CLIENT_ID
      });
      
    } catch (error) {
      console.error('Error creating OAuth URL:', error);
      res.status(500).json({ error: 'Failed to create OAuth URL' });
    }
  });

  // Create account onboarding link
  app.post('/api/stripe/connect/onboarding', isAuthenticated, async (req: any, res) => {
    console.log('Onboarding route called with:', req.body);
    
    try {
      const userId = req.user.id;
      const { accountId } = req.body;

      console.log('Processing onboarding for userId:', userId, 'accountId:', accountId);

      if (!accountId) {
        console.log('Missing accountId in request body');
        return res.status(400).json({ error: 'Account ID is required' });
      }

      // Verify the account belongs to this user
      const accountRecord = await db.select()
        .from(stripeAccounts)
        .where(and(
          eq(stripeAccounts.userId, userId),
          eq(stripeAccounts.stripeAccountId, accountId)
        ))
        .limit(1);

      if (accountRecord.length === 0) {
        console.log('No matching account found for user');
        return res.status(404).json({ error: 'Stripe account not found for this user' });
      }

      console.log('Creating onboarding link for account:', accountId);

      // Create simplified onboarding link
      const accountLink = await stripe.accountLinks.create({
        account: accountId,
        refresh_url: `${req.protocol}://${req.get('host')}/stripe/connect/refresh`,
        return_url: `${req.protocol}://${req.get('host')}/stripe/connect/success`,
        type: 'account_onboarding'
      });

      console.log('Onboarding link created successfully:', accountLink.url);
      res.json({ url: accountLink.url });

    } catch (error) {
      console.error('Error creating onboarding link:', error);
      res.status(500).json({ error: 'Failed to create onboarding link' });
    }
  });

  // OAuth callback handler
  app.get('/stripe/connect/oauth/callback', async (req, res) => {
    try {
      const { code, state, error } = req.query;
      
      console.log('OAuth callback received:', { 
        code: code ? 'present' : 'missing', 
        state: state || 'no state', 
        error: error || 'no error' 
      });
      
      if (error) {
        console.error('OAuth error:', error);
        return res.redirect('/dashboard/tasker?error=' + encodeURIComponent(String(error)));
      }
      
      if (!code) {
        console.error('No authorization code received');
        return res.redirect('/dashboard/tasker?error=no_code');
      }
      
      // Exchange code for access token
      const tokenResponse = await stripe.oauth.token({
        grant_type: 'authorization_code',
        code: code as string,
      });
      
      console.log('OAuth token response:', {
        stripe_user_id: tokenResponse.stripe_user_id,
        access_token: tokenResponse.access_token ? 'present' : 'missing'
      });
      
      // Handle both test flows (no state) and production flows (with state)
      let userId: number | null = null;
      
      if (state) {
        // Production flow with user state
        userId = parseInt(String(state));
        if (isNaN(userId)) {
          console.error('Invalid user ID in state:', state);
          return res.redirect('/dashboard/tasker?error=invalid_state');
        }
      } else {
        // Test flow or missing state - check if user is logged in via session
        if (req.isAuthenticated && req.isAuthenticated() && req.user) {
          userId = req.user.id;
          console.log('Using authenticated user from session:', userId);
        } else {
          console.log('No state and no authenticated session');
          return res.redirect('/login?message=' + encodeURIComponent('Please log in and try connecting your Stripe account again'));
        }
      }
      
      if (tokenResponse.stripe_user_id && userId) {
        // Get fresh account data from Stripe to ensure accurate status
        let accountData;
        try {
          const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
          accountData = await stripe.accounts.retrieve(tokenResponse.stripe_user_id);
          console.log(`📊 Fresh Stripe account data for OAuth completion:`, {
            accountId: tokenResponse.stripe_user_id,
            chargesEnabled: accountData.charges_enabled,
            detailsSubmitted: accountData.details_submitted,
            payoutsEnabled: accountData.payouts_enabled
          });
        } catch (stripeError) {
          console.error('Error fetching Stripe account data:', stripeError);
          // Fallback to basic assumption
          accountData = {
            charges_enabled: true,
            details_submitted: true,
            payouts_enabled: true
          };
        }

        // Update user record with complete Stripe data
        await db.update(users)
          .set({ 
            stripeConnectAccountId: tokenResponse.stripe_user_id,
            stripeConnectChargesEnabled: accountData.charges_enabled,
            stripeConnectOnboardingComplete: accountData.details_submitted,
            stripeConnectPayoutsEnabled: accountData.payouts_enabled,
            stripeConnectAccountStatus: accountData.charges_enabled ? 'active' : 'pending'
          })
          .where(eq(users.id, userId));

        // Create or update stripe account record
        const existingAccount = await db.select()
          .from(stripeAccounts)
          .where(eq(stripeAccounts.userId, userId))
          .limit(1);

        if (existingAccount.length === 0) {
          await db.insert(stripeAccounts).values({
            userId,
            stripeAccountId: tokenResponse.stripe_user_id,
            accountStatus: accountData.charges_enabled ? 'active' : 'pending',
            onboardingComplete: accountData.details_submitted,
            chargesEnabled: accountData.charges_enabled,
            payoutsEnabled: accountData.payouts_enabled,
            email: null,
            businessType: 'individual'
          });
        } else {
          await db.update(stripeAccounts)
            .set({
              stripeAccountId: tokenResponse.stripe_user_id,
              accountStatus: accountData.charges_enabled ? 'active' : 'pending',
              onboardingComplete: accountData.details_submitted,
              chargesEnabled: accountData.charges_enabled,
              payoutsEnabled: accountData.payouts_enabled,
              updatedAt: new Date()
            })
            .where(eq(stripeAccounts.userId, userId));
        }

        console.log(`✅ Linked Stripe account ${tokenResponse.stripe_user_id} to user ${userId} with complete data sync`);
      }
      
      // Redirect to success page
      res.redirect('/stripe/connect/success?account_id=' + tokenResponse.stripe_user_id);
      
    } catch (error) {
      console.error('OAuth callback error:', error);
      res.redirect('/dashboard/tasker?error=oauth_failed');
    }
  });

  // Validate Stripe Connect setup (force refresh)
  app.get('/api/payments/stripe/validate-setup', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      console.log(`🔄 Force validating Stripe Connect setup for user ${userId}`);

      // Get user data
      const user = await dataStorage.getUser(userId);
      
      // Check for Stripe account in stripeAccounts table
      const stripeAccountRecord = await db.select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.userId, userId))
        .limit(1);
      
      const stripeAccountId = stripeAccountRecord[0]?.stripeAccountId || user?.stripeConnectAccountId;
      
      if (!stripeAccountId) {
        console.log(`🚫 No Stripe Connect account found for user ${userId}`);
        return res.json({ 
          isValid: false, 
          message: "No Stripe Connect account found",
          requiresSetup: true 
        });
      }

      // Force refresh from Stripe API to get latest status
      try {
        console.log(`🔍 Refreshing Stripe account status from API: ${stripeAccountId}`);
        const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
        const account = await stripe.accounts.retrieve(stripeAccountId);
        
        console.log(`📊 Fresh Stripe account status for user ${userId}:`, {
          accountId: stripeAccountId,
          chargesEnabled: account.charges_enabled,
          detailsSubmitted: account.details_submitted,
          payoutsEnabled: account.payouts_enabled,
          requirements: account.requirements?.currently_due?.length || 0
        });
        
        // Update both database records with fresh data
        if (stripeAccountRecord.length > 0) {
          await db.update(stripeAccounts)
            .set({
              chargesEnabled: account.charges_enabled,
              payoutsEnabled: account.payouts_enabled,
              onboardingComplete: account.details_submitted,
              accountStatus: account.charges_enabled ? 'active' : 'pending',
              updatedAt: new Date()
            })
            .where(eq(stripeAccounts.userId, userId));
        }
        
        // Sync user record
        await db.update(users)
          .set({
            stripeConnectAccountId: stripeAccountId,
            stripeConnectAccountStatus: account.charges_enabled ? 'active' : 'pending',
            stripeConnectOnboardingComplete: account.details_submitted,
            stripeConnectChargesEnabled: account.charges_enabled,
            stripeConnectPayoutsEnabled: account.payouts_enabled
          })
          .where(eq(users.id, userId));
          
        console.log(`✅ Database sync completed for user ${userId}`);
        
        const isSetupComplete = account.charges_enabled;
        
        return res.json({
          isValid: isSetupComplete,
          accountId: stripeAccountId,
          chargesEnabled: account.charges_enabled,
          onboardingComplete: account.details_submitted,
          payoutsEnabled: account.payouts_enabled,
          message: isSetupComplete 
            ? "Stripe Connect setup is complete and ready"
            : "Stripe Connect setup is incomplete - charges not enabled"
        });
        
      } catch (stripeError) {
        console.error('Error refreshing from Stripe API:', stripeError);
        
        // Fallback to database records
        const dbChargesEnabled = stripeAccountRecord[0]?.chargesEnabled || user?.stripeConnectChargesEnabled;
        const dbOnboardingComplete = stripeAccountRecord[0]?.onboardingComplete || user?.stripeConnectOnboardingComplete;
        
        return res.json({
          isValid: !!dbChargesEnabled,
          accountId: stripeAccountId,
          chargesEnabled: dbChargesEnabled,
          onboardingComplete: dbOnboardingComplete,
          message: dbChargesEnabled 
            ? "Setup validated from database cache"
            : "Setup incomplete based on cached data"
        });
      }
      
    } catch (error) {
      console.error('Error validating Stripe setup:', error);
      res.status(500).json({ 
        isValid: false, 
        error: 'Failed to validate setup',
        message: 'Server error during validation'
      });
    }
  });

  // Get account status
  app.get('/api/stripe/connect/account-status', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;

      const accountRecord = await db.select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.userId, userId))
        .limit(1);

      if (accountRecord.length === 0) {
        return res.json({ hasAccount: false });
      }

      const account = accountRecord[0];
      
      // Fetch latest status from Stripe
      try {
        const stripeAccount = await stripe.accounts.retrieve(account.stripeAccountId);
        
        // Update local record with latest data
        await db.update(stripeAccounts)
          .set({
            chargesEnabled: stripeAccount.charges_enabled,
            payoutsEnabled: stripeAccount.payouts_enabled,
            onboardingComplete: stripeAccount.details_submitted,
            requirementsCurrentlyDue: stripeAccount.requirements?.currently_due || [],
            requirementsEventuallyDue: stripeAccount.requirements?.eventually_due || [],
            requirementsPastDue: stripeAccount.requirements?.past_due || [],
            updatedAt: new Date()
          })
          .where(eq(stripeAccounts.userId, userId));

        res.json({
          hasAccount: true,
          accountId: account.stripeAccountId,
          onboardingComplete: stripeAccount.details_submitted,
          chargesEnabled: stripeAccount.charges_enabled,
          payoutsEnabled: stripeAccount.payouts_enabled,
          requirementsCurrentlyDue: stripeAccount.requirements?.currently_due || [],
          requirementsPastDue: stripeAccount.requirements?.past_due || [],
          accountStatus: account.accountStatus
        });

      } catch (stripeError) {
        console.error('Error fetching Stripe account:', stripeError);
        // Return cached data if Stripe API fails
        res.json({
          hasAccount: true,
          accountId: account.stripeAccountId,
          onboardingComplete: account.onboardingComplete,
          chargesEnabled: account.chargesEnabled,
          payoutsEnabled: account.payoutsEnabled,
          requirementsCurrentlyDue: account.requirementsCurrentlyDue,
          requirementsPastDue: account.requirementsPastDue,
          accountStatus: account.accountStatus
        });
      }

    } catch (error) {
      console.error('Error fetching account status:', error);
      res.status(500).json({ error: 'Failed to fetch account status' });
    }
  });

  // Create Express Dashboard login link
  app.post('/api/stripe/connect/dashboard', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;

      const accountRecord = await db.select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.userId, userId))
        .limit(1);

      if (accountRecord.length === 0) {
        return res.status(404).json({ error: 'No Stripe account found' });
      }

      const loginLink = await stripe.accounts.createLoginLink(
        accountRecord[0].stripeAccountId
      );

      res.json({ url: loginLink.url });

    } catch (error) {
      console.error('Error creating dashboard link:', error);
      res.status(500).json({ error: 'Failed to create dashboard link' });
    }
  });

  // Stripe Connect webhook handler
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!endpointSecret) {
      console.error('Stripe webhook secret not configured');
      return res.status(400).send('Webhook secret not configured');
    }

    let event;

    try {
      event = stripe.webhooks.constructEvent(req.body, sig as string, endpointSecret);
    } catch (err: any) {
      console.error('Webhook signature verification failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
      switch (event.type) {
        case 'account.updated':
          const account = event.data.object as Stripe.Account;
          
          // Update account status in database
          await db.update(stripeAccounts)
            .set({
              chargesEnabled: account.charges_enabled,
              payoutsEnabled: account.payouts_enabled,
              onboardingComplete: account.details_submitted,
              requirementsCurrentlyDue: account.requirements?.currently_due || [],
              requirementsEventuallyDue: account.requirements?.eventually_due || [],
              requirementsPastDue: account.requirements?.past_due || [],
              updatedAt: new Date()
            })
            .where(eq(stripeAccounts.stripeAccountId, account.id));

          console.log('Updated Stripe account:', account.id);
          break;

        case 'account.application.deauthorized':
          // Handle account disconnection
          const deauthorizedAccount = event.data.object as any;
          await db.delete(stripeAccounts)
            .where(eq(stripeAccounts.stripeAccountId, deauthorizedAccount.id));
          
          console.log('Deauthorized Stripe account:', deauthorizedAccount.id);
          break;

        default:
          console.log(`Unhandled event type: ${event.type}`);
      }

      res.json({ received: true });

    } catch (error) {
      console.error('Error processing webhook:', error);
      res.status(500).json({ error: 'Webhook processing failed' });
    }
  });

  // NEW: Simple Stripe Connect status check endpoint for proposal submission
  app.get('/api/payments/stripe/check-status', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      
      // Check if user has Stripe Connect setup with charges enabled
      const [userStripeStatus] = await db.select({
        stripeConnectAccountId: users.stripeConnectAccountId,
        stripeConnectChargesEnabled: users.stripeConnectChargesEnabled
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
      
      if (!userStripeStatus) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      // Check if Stripe Connect is properly set up
      const setupRequired = !userStripeStatus.stripeConnectAccountId || !userStripeStatus.stripeConnectChargesEnabled;
      
      console.log(`🔗 Stripe Connect status check for user ${userId}:`, {
        hasAccountId: !!userStripeStatus.stripeConnectAccountId,
        chargesEnabled: userStripeStatus.stripeConnectChargesEnabled,
        setupRequired
      });
      
      res.json({
        setupRequired,
        hasAccountId: !!userStripeStatus.stripeConnectAccountId,
        chargesEnabled: userStripeStatus.stripeConnectChargesEnabled
      });
      
    } catch (error) {
      console.error('Error checking Stripe Connect status:', error);
      res.status(500).json({ error: 'Failed to check Stripe Connect status' });
    }
  });

  // Payment processing for jobs with Connect
  app.post('/api/stripe/create-payment-intent', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId, amount } = req.body;
      const userId = req.user.id;

      if (!jobId || !amount || amount <= 0) {
        return res.status(400).json({ error: 'Job ID and valid amount are required' });
      }

      // Get job details
      const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Verify user is the job poster
      if (job.userId !== userId) {
        return res.status(403).json({ error: 'Only job poster can create payment' });
      }

      // Get tasker's Stripe account
      if (!job.assignedTaskerId) {
        return res.status(400).json({ error: 'Job must be assigned to a tasker' });
      }

      const taskerAccount = await db.select()
        .from(stripeAccounts)
        .where(eq(stripeAccounts.userId, job.assignedTaskerId))
        .limit(1);

      if (taskerAccount.length === 0 || !taskerAccount[0].chargesEnabled) {
        return res.status(400).json({ error: 'Tasker has not completed payment setup' });
      }

      // Calculate platform fee (12% Bronze tier)
      const platformFee = Math.round(amount * 0.12);
      const taskerAmount = amount - platformFee;

      // Create payment intent with Connect - this will appear in Stripe dashboard
      console.log('💳 Creating Stripe payment intent:', {
        amount: amount / 100, // Display in dollars
        currency: 'AUD',
        platformFee: platformFee / 100,
        taskerAmount: taskerAmount / 100,
        taskerAccountId: taskerAccount[0].stripeAccountId
      });

      const paymentIntent = await stripe.paymentIntents.create({
        amount: amount, // amount in cents
        currency: 'aud',
        application_fee_amount: platformFee,
        transfer_data: {
          destination: taskerAccount[0].stripeAccountId,
        },
        metadata: {
          jobId: jobId.toString(),
          posterId: userId.toString(),
          taskerId: job.assignedTaskerId.toString(),
          platformFee: platformFee.toString(),
          taskerAmount: taskerAmount.toString(),
          platform: 'MiJobs',
          description: `Payment for job: ${job.title}`
        },
        description: `MiJobs payment for: ${job.title}`,
        statement_descriptor_suffix: 'MIJOBS'
      });

      console.log('✅ Payment intent created successfully:', {
        id: paymentIntent.id,
        client_secret: paymentIntent.client_secret ? 'Present' : 'Missing',
        status: paymentIntent.status,
        amount: paymentIntent.amount / 100,
        application_fee: paymentIntent.application_fee_amount / 100,
        destination: paymentIntent.transfer_data?.destination
      });

      // Log for Stripe dashboard tracking
      console.log('📊 STRIPE DASHBOARD: Payment intent created and will be visible in your Stripe dashboard');
      console.log('💰 Transaction details that will appear in Stripe:');
      console.log(`   - Payment ID: ${paymentIntent.id}`);
      console.log(`   - Amount: $${paymentIntent.amount / 100} AUD`);
      console.log(`   - Platform Fee: $${paymentIntent.application_fee_amount / 100} AUD`);
      console.log(`   - Description: ${paymentIntent.description}`);
      console.log(`   - Connect Account: ${paymentIntent.transfer_data?.destination || 'N/A'}`);

      // Update job with payment details
      await db.update(jobs)
        .set({
          stripePaymentIntentId: paymentIntent.id,
          stripeTransferGroup: paymentIntent.transfer_group,
          platformFee,
          taskerEarnings: taskerAmount,
          paymentStatus: 'pending'
        })
        .where(eq(jobs.id, jobId));

      res.json({ 
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id 
      });

    } catch (error) {
      console.error('Error creating payment intent:', error);
      res.status(500).json({ error: 'Failed to create payment intent' });
    }
  });

  // Payment Release and Dispute Resolution Endpoints

  // Mark job as completed by tasker (PATCH endpoint for frontend compatibility)
  app.patch('/api/jobs/:jobId/complete', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId } = req.params;
      const taskerId = req.user.id;

      // Get job details
      const [jobData] = await db.select().from(jobs).where(eq(jobs.id, parseInt(jobId)));
      
      if (!jobData) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (jobData.assignedTaskerId !== taskerId) {
        return res.status(403).json({ error: 'Only assigned tasker can mark job as complete' });
      }

      if (!['assigned', 'in_progress'].includes(jobData.status)) {
        return res.status(400).json({ error: 'Job must be assigned or in progress to be completed' });
      }

      // Update job to completed status
      await db.update(jobs)
        .set({
          status: 'completed',
          completedAt: new Date(),
          completedByTaskerAt: new Date(),
        })
        .where(eq(jobs.id, parseInt(jobId)));

      // Send notification to job poster
      if (jobData.userId) {
        try {
          await db.insert(notifications).values({
            userId: jobData.userId,
            type: 'job_completed',
            title: 'Job Completed',
            message: `${jobData.title} has been completed. You can now leave a review.`,
            relatedId: jobData.id,
            relatedType: 'job',
            read: false,
          });

          // Send email notification to poster
          const [poster] = await db.select().from(users).where(eq(users.id, jobData.userId));
          if (poster && poster.email) {
            try {
              await notificationService.sendJobCompletionNotification(
                poster.email,
                `${poster.firstName} ${poster.lastName}`,
                jobData.title,
                false // isTasker = false (sending to poster)
              );
              console.log(`✅ Job completion email sent to poster: ${poster.email}`);
            } catch (emailError) {
              console.error('Failed to send job completion email to poster:', emailError);
            }
          }

          // Send email notification to tasker
          const [tasker] = await db.select().from(users).where(eq(users.id, taskerId));
          if (tasker && tasker.email) {
            try {
              await notificationService.sendJobCompletionNotification(
                tasker.email,
                `${tasker.firstName} ${tasker.lastName}`,
                jobData.title,
                true // isTasker = true (sending to tasker)
              );
              console.log(`✅ Job completion email sent to tasker: ${tasker.email}`);
            } catch (emailError) {
              console.error('Failed to send job completion email to tasker:', emailError);
            }
          }

          // Generate and send invoice with correct pricing from accepted proposal
          try {
            const [acceptedProposal] = await db.select()
              .from(proposals)
              .where(and(eq(proposals.jobId, jobData.id), eq(proposals.status, 'accepted')))
              .limit(1);

            if (acceptedProposal && poster && poster.email) {
              const agreedPrice = acceptedProposal.proposedPrice / 100; // Convert from cents to dollars
              const platformFee = Math.round(agreedPrice * 0.12 * 100) / 100; // 12% platform fee (Bronze tier)
              const taskerEarnings = agreedPrice - platformFee; // Remaining amount to tasker

              await generateAndSendInvoice({
                jobId: jobData.id,
                jobTitle: jobData.title,
                amount: agreedPrice,
                currency: 'AUD',
                paymentIntentId: 'job_completion_' + jobData.id,
                posterEmail: poster.email,
                posterName: `${poster.firstName} ${poster.lastName}`,
                platformFee: platformFee,
                taskerEarnings: taskerEarnings
              });
              console.log(`✅ Completion invoice sent to poster with correct amount: $${agreedPrice}`);
            }
          } catch (invoiceError) {
            console.error('Failed to send completion invoice:', invoiceError);
          }

          // Broadcast to poster via WebSocket
          broadcastToUser(jobData.userId, {
            type: 'job_completed',
            jobId: jobData.id,
            message: `${jobData.title} has been completed by the tasker`
          });

          // Broadcast to tasker for dashboard stats update (with null safety)
          if (taskerId) {
            broadcastToUser(taskerId, {
              type: 'job_completed',
              jobId: jobData.id,
              taskerId: taskerId,
              status: 'completed'
            });
          }
        } catch (notificationError) {
          console.error('Error sending notification:', notificationError);
          // Continue even if notification fails
        }
      }

      res.json({ success: true, message: 'Job marked as completed' });
    } catch (error) {
      console.error('Error completing job:', error);
      res.status(500).json({ error: 'Failed to complete job' });
    }
  });

  // Mark job as completed by tasker (POST endpoint for backward compatibility)
  app.post('/api/jobs/:jobId/complete', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId } = req.params;
      const taskerId = req.user?.id;
      
      // Null safety guard for user ID
      if (!taskerId) {
        console.log('Null safety guard triggered: complete job endpoint - no user ID');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const [job] = await db.select().from(jobs).where(eq(jobs.id, parseInt(jobId)));
      
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (job.assignedTaskerId !== taskerId) {
        return res.status(403).json({ error: 'Only assigned tasker can mark job as complete' });
      }

      if (job.status !== 'in_progress' && job.status !== 'assigned' && job.status !== 'accepted') {
        return res.status(400).json({ error: 'Job must be assigned, accepted, or in progress to mark as complete' });
      }

      // Update job status
      await db.update(jobs).set({
        status: 'completed_by_tasker',
        completedByTaskerAt: new Date(),
      }).where(eq(jobs.id, parseInt(jobId)));

      // Get tasker details for notifications
      const taskerUser = await dataStorage.getUser(taskerId);
      const taskerName = taskerUser ? `${taskerUser.firstName} ${taskerUser.lastName}`.trim() : 'The tasker';
      
      console.log(`🏁 Creating job completion notifications for poster ${job.userId}`);

      // Create unified notification for poster
      const completionNotificationId = `job_completed_${job.id}_${job.userId}_${Date.now()}`;
      await dataStorage.createUnifiedNotification({
        id: completionNotificationId,
        userId: job.userId,
        type: 'job_completed_by_tasker',
        title: 'Job Completed',
        message: `${taskerName} has marked "${job.title}" as completed. Please review the work and release payment.`,
        actionUrl: `/job/${job.id}`,
        senderId: taskerId,
        senderName: taskerName,
        senderAvatar: taskerUser?.avatar || null,
        messagePreview: null,
        jobId: job.id,
        jobTitle: job.title,
        proposalId: null,
        taskerName: taskerName,
        taskerAvatar: taskerUser?.avatar || null,
        amount: null,
        paymentType: null,
        completedBy: taskerName,
        metadata: JSON.stringify({
          completedAt: new Date().toISOString(),
          jobCategory: job.category,
          jobLocation: job.location
        }),
        createdAt: new Date(),
        read: false,
        deleted: false,
        pushSent: false
      });

      // Send email notification to poster about tasker completion
      const [poster] = await db.select().from(users).where(eq(users.id, job.userId!));
      if (poster && poster.email) {
        try {
          await notificationService.sendJobCompletionNotification(
            poster.email,
            `${poster.firstName} ${poster.lastName}`,
            job.title,
            false // isTasker = false (sending to poster)
          );
          console.log(`✅ Tasker completion email sent to poster: ${poster.email}`);
        } catch (emailError) {
          console.error('Failed to send tasker completion email to poster:', emailError);
        }
      }

      // Send real-time WebSocket notification to poster
      broadcastToUser(job.userId, {
        type: 'job_completed_by_tasker',
        jobId: job.id,
        jobTitle: job.title,
        taskerName: taskerName,
        message: `${job.title} has been completed by ${taskerName}`
      });

      // Send SMS notification to poster
      if (job.contactPhone) {
        try {
          const { smsService } = await import('./services/sms-service');
          await smsService.sendSMS(
            job.contactPhone,
            `🎯 JOB COMPLETED! ${taskerName} has finished "${job.title}". Please review the work and release payment: https://mijobs.com.au/job/${job.id}`
          );
          console.log(`📱 SMS sent to poster: ${job.contactPhone}`);
        } catch (smsError) {
          console.error('Failed to send SMS to poster:', smsError);
        }
      }

      // Send push notification to poster
      try {
        const { pushNotificationService } = await import('./push-notifications');
        await pushNotificationService.sendNotification(job.userId, {
          title: 'Job Completed',
          body: `${taskerName} has completed "${job.title}". Review and release payment.`,
          data: {
            type: 'job_completed_by_tasker',
            jobId: job.id.toString(),
            actionUrl: `/job/${job.id}`
          }
        });
        console.log(`🔔 Push notification sent to poster ${job.userId}`);
      } catch (pushError) {
        console.error('Failed to send push notification to poster:', pushError);
      }

      res.json({ success: true, message: 'Job marked as completed' });
    } catch (error) {
      console.error('Error marking job complete:', error);
      res.status(500).json({ error: 'Failed to mark job as complete' });
    }
  });

  // Poster job completion endpoint
  app.post('/api/jobs/:jobId/complete-by-poster', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId } = req.params;
      const posterId = req.user.id;

      const [job] = await db.select().from(jobs).where(eq(jobs.id, parseInt(jobId)));
      
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (job.userId !== posterId) {
        return res.status(403).json({ error: 'Only job poster can mark job as complete' });
      }

      if (job.status !== 'assigned' && job.status !== 'accepted') {
        return res.status(400).json({ error: 'Job must be assigned or accepted to mark as complete' });
      }

      // Update job status
      await db.update(jobs).set({
        status: 'completed',
        completedAt: new Date(),
      }).where(eq(jobs.id, parseInt(jobId)));

      // Notify assigned tasker if there is one
      if (job.assignedTaskerId) {
        await db.insert(notifications).values({
          userId: job.assignedTaskerId,
          type: 'job_completed',
          title: 'Job Marked Complete',
          message: `${job.title} has been marked as completed by the job poster.`,
          relatedId: job.id,
          relatedType: 'job',
          read: false,
        });

        // Broadcast to tasker via WebSocket
        broadcastToUser(job.assignedTaskerId, {
          type: 'job_completed',
          jobId: job.id,
          message: `${job.title} has been completed`
        });
      }

      res.json({ 
        success: true, 
        message: 'Job marked as completed successfully' 
      });
    } catch (error) {
      console.error('Error completing job by poster:', error);
      res.status(500).json({ error: 'Failed to complete job' });
    }
  });

  // NOTE: Duplicate POST payment release endpoint removed - using PATCH endpoint above instead

  // Raise dispute (called by poster)
  app.post('/api/jobs/:jobId/dispute', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId } = req.params;
      const { description, attachments = [] } = req.body;
      const posterId = req.user.id;

      if (!description || description.trim().length < 10) {
        return res.status(400).json({ error: 'Dispute description must be at least 10 characters' });
      }

      const [job] = await db.select().from(jobs).where(eq(jobs.id, parseInt(jobId)));
      
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (job.userId !== posterId) {
        return res.status(403).json({ error: 'Only job poster can raise disputes' });
      }

      if (job.status !== 'completed_by_tasker' && job.status !== 'completed') {
        return res.status(400).json({ error: 'Can only dispute jobs that have been completed' });
      }

      // Get accepted proposal
      const [proposal] = await db.select().from(proposals)
        .where(and(eq(proposals.jobId, parseInt(jobId)), eq(proposals.status, 'accepted')));

      if (!proposal) {
        return res.status(400).json({ error: 'No accepted proposal found for this job' });
      }

      // Create dispute record
      const [dispute] = await db.insert(paymentDisputes).values({
        jobId: parseInt(jobId),
        posterId,
        taskerId: job.assignedTaskerId!,
        proposalId: proposal.id,
        description: description.trim(),
        attachments,
        jobTitle: job.title,
        proposalAmount: proposal.proposedPrice,
        taskDate: new Date(),
        status: 'open',
      }).returning();

      // Update job status
      await db.update(jobs).set({
        status: 'under_dispute',
        paymentStatus: 'disputed',
        disputeRaisedAt: new Date(),
      }).where(eq(jobs.id, parseInt(jobId)));

      // Get user details for email
      const [poster] = await db.select().from(users).where(eq(users.id, posterId));
      const [tasker] = await db.select().from(users).where(eq(users.id, job.assignedTaskerId!));

      // Send comprehensive email notifications to both support and user
      try {
        const emailSent = await notificationService.sendComprehensiveDisputeNotification(dispute.id, {
          jobTitle: job.title,
          posterName: `${poster?.firstName} ${poster?.lastName}`,
          posterEmail: poster?.email || '',
          taskerName: `${tasker?.firstName} ${tasker?.lastName}`,
          amount: proposal.proposedPrice / 100, // Convert from cents to dollars
          description: description.trim(),
          attachments: attachments,
          jobId: parseInt(jobId),
        });
        
        if (!emailSent) {
          console.error('❌ Failed to send dispute confirmation emails');
          throw new Error('Email delivery failed');
        }
        console.log(`✅ Dispute confirmation emails sent to support and ${poster?.email}`);
      } catch (emailError) {
        console.error('Failed to send dispute confirmation emails:', emailError);
      }

      // Notify tasker about dispute (with null safety)
      if (job.assignedTaskerId) {
        await db.insert(notifications).values({
          userId: job.assignedTaskerId,
          type: 'dispute_raised',
          title: 'Payment Dispute Raised',
          message: `A dispute has been raised for "${job.title}". Our support team will review it.`,
          relatedId: job.id,
          relatedType: 'job',
          read: false,
        });
      }

      // Broadcast to tasker via WebSocket (with null safety)
      if (job.assignedTaskerId) {
        broadcastToUser(job.assignedTaskerId, {
          type: 'dispute_raised',
          jobId: job.id,
          disputeId: dispute.id,
          message: `Dispute raised for ${job.title}`
        });
      }

      res.json({ 
        success: true, 
        message: 'Dispute raised successfully', 
        disputeId: dispute.id 
      });
    } catch (error) {
      console.error('Error raising dispute:', error);
      res.status(500).json({ error: 'Failed to raise dispute' });
    }
  });

  // Test invoice generation endpoint
  app.post('/api/generate-test-invoice', async (req: any, res) => {
    try {
      const { jobId, jobTitle, amount, currency, paymentIntentId, posterEmail, posterName, platformFee, taskerEarnings } = req.body;

      console.log('🧪 Generating test invoice with corrected amounts...');
      
      await generateAndSendInvoice({
        jobId: jobId,
        jobTitle: jobTitle,
        amount: amount, // Already in dollars
        currency: currency || 'AUD',
        paymentIntentId: paymentIntentId || 'test_invoice',
        posterEmail: posterEmail,
        posterName: posterName,
        platformFee: platformFee, // Already in dollars
        taskerEarnings: taskerEarnings // Already in dollars
      });

      console.log(`✅ Test invoice sent successfully to: ${posterEmail}`);
      res.json({ success: true, message: 'Test invoice sent successfully' });
    } catch (error) {
      console.error('Error generating test invoice:', error);
      res.status(500).json({ error: 'Failed to generate test invoice' });
    }
  });

  // Resend invoice for completed job
  app.post('/api/jobs/:jobId/resend-invoice', isAuthenticated, async (req: any, res) => {
    try {
      const jobId = parseInt(req.params.jobId);
      const userId = req.user?.id;

      // Get job details
      const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
      
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Check if user is the poster of this job
      if (job.userId !== userId) {
        return res.status(403).json({ error: 'Only job poster can resend invoice' });
      }

      // Check if payment has been released
      if (job.paymentStatus !== 'released') {
        return res.status(400).json({ error: 'Payment has not been released yet' });
      }

      // Get poster details and accepted proposal for correct pricing
      const poster = await dataStorage.getUser(job.userId);
      
      // Get the accepted proposal to use the correct agreed-upon price
      const [acceptedProposal] = await db.select()
        .from(proposals)
        .where(and(eq(proposals.jobId, job.id), eq(proposals.status, 'accepted')))
        .limit(1);
      
      if (poster && poster.email && acceptedProposal) {
        const agreedPrice = acceptedProposal.proposedPrice / 100; // Convert from cents to dollars
        const platformFee = Math.round(agreedPrice * 0.12 * 100) / 100; // 12% platform fee (Bronze tier)
        const taskerEarnings = agreedPrice - platformFee; // Remaining amount to tasker
        
        console.log(`📧 Resending invoice for job ${jobId} - Agreed Price: $${agreedPrice}, Platform Fee: $${platformFee}, Tasker Earnings: $${taskerEarnings}`);
        
        await generateAndSendInvoice({
          jobId: job.id,
          jobTitle: job.title,
          amount: agreedPrice, // Use agreed proposal price
          currency: 'AUD',
          paymentIntentId: job.stripePaymentIntentId || 'manual-release',
          posterEmail: poster.email,
          posterName: `${poster.firstName} ${poster.lastName}`,
          platformFee: platformFee, // Calculated 5% platform fee
          taskerEarnings: taskerEarnings // Calculated tasker earnings
        });
        
        console.log(`📧 Invoice email resent to poster ${poster.email} for job: ${job.title} (Agreed Price: $${agreedPrice})`);
        res.json({ 
          success: true, 
          message: 'Invoice email sent successfully',
          amount: agreedPrice,
          recipient: poster.email
        });
      } else {
        console.log('⚠️ Cannot resend invoice - missing poster email or accepted proposal for job', job.id);
        res.status(400).json({ error: 'Cannot resend invoice - missing required data' });
      }
    } catch (error) {
      console.error('Error resending invoice:', error);
      res.status(500).json({ error: 'Failed to resend invoice' });
    }
  });

  // Resend dispute confirmation email
  app.post('/api/resend-dispute-email', async (req: any, res) => {
    try {
      const { disputeId, posterEmail } = req.body;

      if (!disputeId) {
        return res.status(400).json({ error: 'Dispute ID is required' });
      }

      // Get dispute details
      const [dispute] = await db.select().from(paymentDisputes).where(eq(paymentDisputes.id, disputeId));
      
      if (!dispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }

      // Get job details
      const [job] = await db.select().from(jobs).where(eq(jobs.id, dispute.jobId));
      
      // Get user details
      const [poster] = await db.select().from(users).where(eq(users.id, dispute.posterId));
      const [tasker] = await db.select().from(users).where(eq(users.id, dispute.taskerId));

      if (!job || !poster || !tasker) {
        return res.status(404).json({ error: 'Related data not found' });
      }

      // Send comprehensive email notifications
      const success = await notificationService.sendComprehensiveDisputeNotification(dispute.id, {
        jobTitle: job.title,
        posterName: `${poster.firstName} ${poster.lastName}`,
        posterEmail: poster.email,
        taskerName: `${tasker.firstName} ${tasker.lastName}`,
        amount: dispute.proposalAmount,
        description: dispute.description,
        attachments: dispute.attachments || [],
        jobId: job.id,
      });

      if (success) {
        // Update the dispute record to mark email as sent
        await db.update(paymentDisputes).set({
          supportEmailSent: true,
          updatedAt: new Date()
        }).where(eq(paymentDisputes.id, disputeId));

        console.log(`✅ Dispute confirmation emails resent successfully for dispute ${disputeId}`);
        res.json({ 
          success: true, 
          message: 'Dispute confirmation emails sent successfully',
          recipients: ['smithdan35190@gmail.com', poster.email]
        });
      } else {
        res.status(500).json({ error: 'Failed to send emails' });
      }
    } catch (error) {
      console.error('Error resending dispute email:', error);
      res.status(500).json({ error: 'Failed to resend dispute email' });
    }
  });

  // Get job payment status
  app.get('/api/jobs/:jobId/payment-status', isAuthenticated, async (req: any, res) => {
    try {
      const { jobId } = req.params;
      const userId = req.user.id;

      const [job] = await db.select().from(jobs).where(eq(jobs.id, parseInt(jobId)));
      
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Check if user is involved in this job
      if (job.userId !== userId && job.assignedTaskerId !== userId) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const paymentStatus = {
        jobId: job.id,
        status: job.status,
        paymentStatus: job.paymentStatus,
        finalPrice: job.finalPrice,
        platformFee: job.platformFee,
        taskerEarnings: job.taskerEarnings,
        completedByTaskerAt: job.completedByTaskerAt,
        paymentReleasedAt: job.paymentReleasedAt,
        disputeRaisedAt: job.disputeRaisedAt,
        completedAt: job.completedAt,
        canReleasePayment: job.userId === userId && (job.status === 'completed_by_tasker' || job.status === 'completed') && job.paymentStatus === 'payment_held',
        canRaiseDispute: job.userId === userId && (job.status === 'completed_by_tasker' || job.status === 'completed') && job.paymentStatus === 'payment_held',
        canMarkComplete: job.assignedTaskerId === userId && job.status === 'in_progress'
      };

      res.json(paymentStatus);
    } catch (error) {
      console.error('Error getting payment status:', error);
      res.status(500).json({ error: 'Failed to get payment status' });
    }
  });

  // Get dispute details
  app.get('/api/disputes/:disputeId', isAuthenticated, async (req: any, res) => {
    try {
      const { disputeId } = req.params;
      const userId = req.user.id;

      const [dispute] = await db.select().from(paymentDisputes).where(eq(paymentDisputes.id, parseInt(disputeId)));
      
      if (!dispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }

      // Check if user is involved in this dispute
      if (dispute.posterId !== userId && dispute.taskerId !== userId) {
        return res.status(403).json({ error: 'Access denied' });
      }

      res.json(dispute);
    } catch (error) {
      console.error('Error getting dispute:', error);
      res.status(500).json({ error: 'Failed to get dispute' });
    }
  });



  // Database export to XLS endpoint (for testing - remove admin requirement temporarily)
  app.get('/api/admin/export/database', isAuthenticated, async (req: any, res) => {
    try {
      console.log('Starting database export...');
      
      // Fetch all data from the database
      const [allUsers, allJobs, allProposals, allMessages, allConversations, allReviews, allDisputes, allNotifications, allJobComments] = await Promise.all([
        db.select().from(users),
        db.select().from(jobs),
        db.select().from(proposals),
        db.select().from(messages),
        db.select().from(conversations),
        db.select().from(reviews),
        db.select().from(paymentDisputes),
        db.select().from(notifications),
        db.select().from(jobComments)
      ]);

      console.log(`Exporting: ${allUsers.length} users, ${allJobs.length} jobs, ${allProposals.length} proposals`);

      // Create workbook
      const workbook = XLSX.utils.book_new();

      // Users sheet
      const usersData = allUsers.map(user => ({
        'User ID': user.id,
        'Email': user.email,
        'First Name': user.firstName || '',
        'Last Name': user.lastName || '',
        'User Type': user.userType || '',
        'Phone': user.phone || '',
        'Location': user.location || '',
        'Industry': user.industryType || '',
        'Experience': user.experienceYears || '',
        'Verified': user.verified ? 'Yes' : 'No',
        'Rating': user.rating || 0,
        'Total Jobs': user.totalJobs || 0,
        'Created At': user.createdAt ? new Date(user.createdAt).toLocaleDateString() : ''
      }));
      const usersSheet = XLSX.utils.json_to_sheet(usersData);
      XLSX.utils.book_append_sheet(workbook, usersSheet, 'Users');

      // Jobs sheet
      const jobsData = allJobs.map(job => ({
        'Job ID': job.id,
        'Title': job.title,
        'Description': job.description || '',
        'Category': job.category || '',
        'Location': job.location || '',
        'Budget': (job.budget || 0) / 100, // Convert from cents to dollars
        'Final Price': job.finalPrice || 0,
        'Status': job.status || '',
        'Poster ID': job.userId,
        'Assigned Tasker ID': job.assignedTaskerId || '',
        'Created At': job.createdAt ? new Date(job.createdAt).toLocaleDateString() : '',
        'Timeline Date': job.timelineDate ? new Date(job.timelineDate).toLocaleDateString() : '',
        'Payment Status': job.paymentStatus || ''
      }));
      const jobsSheet = XLSX.utils.json_to_sheet(jobsData);
      XLSX.utils.book_append_sheet(workbook, jobsSheet, 'Jobs');

      // Proposals sheet
      const proposalsData = allProposals.map(proposal => ({
        'Proposal ID': proposal.id,
        'Job ID': proposal.jobId,
        'User ID': proposal.userId,
        'Proposed Price': proposal.proposedPrice || 0,
        'Timeline': proposal.timeline || '',
        'Message': proposal.message || '',
        'Status': proposal.status || '',
        'Created At': proposal.createdAt ? new Date(proposal.createdAt).toLocaleDateString() : ''
      }));
      const proposalsSheet = XLSX.utils.json_to_sheet(proposalsData);
      XLSX.utils.book_append_sheet(workbook, proposalsSheet, 'Proposals');

      // Messages sheet (limited for privacy)
      const messagesData = allMessages.map(message => ({
        'Message ID': message.id,
        'Conversation ID': message.conversationId,
        'Sender ID': message.senderId,
        'Message Type': message.messageType || 'text',
        'Created At': message.createdAt ? new Date(message.createdAt).toLocaleDateString() : '',
        'Has Attachment': (message.attachments && message.attachments.length > 0) || message.imageUrl ? 'Yes' : 'No'
      }));
      const messagesSheet = XLSX.utils.json_to_sheet(messagesData);
      XLSX.utils.book_append_sheet(workbook, messagesSheet, 'Messages');

      // Reviews sheet
      const reviewsData = allReviews.map(review => ({
        'Review ID': review.id,
        'Job ID': review.jobId,
        'Reviewer ID': review.reviewerId,
        'Reviewee ID': review.revieweeId,
        'Rating': review.rating || 0,
        'Comment': review.comment || '',
        'Created At': review.createdAt ? new Date(review.createdAt).toLocaleDateString() : ''
      }));
      const reviewsSheet = XLSX.utils.json_to_sheet(reviewsData);
      XLSX.utils.book_append_sheet(workbook, reviewsSheet, 'Reviews');

      // Disputes sheet
      const disputesData = allDisputes.map(dispute => ({
        'Dispute ID': dispute.id,
        'Job ID': dispute.jobId,
        'Poster ID': dispute.posterId,
        'Tasker ID': dispute.taskerId,
        'Status': dispute.status || '',
        'Description': dispute.description || '',
        'Resolution': dispute.resolution || '',
        'Created At': dispute.createdAt ? new Date(dispute.createdAt).toLocaleDateString() : '',
        'Resolved At': dispute.resolvedAt ? new Date(dispute.resolvedAt).toLocaleDateString() : ''
      }));
      const disputesSheet = XLSX.utils.json_to_sheet(disputesData);
      XLSX.utils.book_append_sheet(workbook, disputesSheet, 'Disputes');

      // Summary sheet
      const summaryData = [
        { 'Metric': 'Total Users', 'Count': allUsers.length },
        { 'Metric': 'Total Jobs', 'Count': allJobs.length },
        { 'Metric': 'Total Proposals', 'Count': allProposals.length },
        { 'Metric': 'Total Messages', 'Count': allMessages.length },
        { 'Metric': 'Total Reviews', 'Count': allReviews.length },
        { 'Metric': 'Total Disputes', 'Count': allDisputes.length },
        { 'Metric': 'Verified Users', 'Count': allUsers.filter(u => u.verified).length },
        { 'Metric': 'Active Jobs', 'Count': allJobs.filter(j => j.status === 'posted' || j.status === 'assigned').length },
        { 'Metric': 'Completed Jobs', 'Count': allJobs.filter(j => j.status === 'completed').length },
        { 'Metric': 'Export Date', 'Count': new Date().toLocaleString() }
      ];
      const summarySheet = XLSX.utils.json_to_sheet(summaryData);
      XLSX.utils.book_append_sheet(workbook, summarySheet, 'Summary');

      // Generate buffer
      const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

      // Set headers for file download
      const filename = `mijobs_database_export_${new Date().toISOString().split('T')[0]}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', buffer.length);

      console.log(`Database export completed: ${filename}`);
      res.send(buffer);
    } catch (error) {
      console.error('Error exporting database:', error);
      res.status(500).json({ error: 'Failed to export database' });
    }
  });

  // Test endpoint for real-time notifications
  app.post('/api/test/notification', async (req: any, res) => {
    try {
      const { userId, type, title, message } = req.body;
      
      if (!userId || !type || !title || !message) {
        return res.status(400).json({ error: 'Missing required fields: userId, type, title, message' });
      }
      
      console.log(`🧪 Test notification request for user ${userId}:`, { type, title, message });
      
      // Create a test notification
      await broadcastNotification(userId, {
        id: `test_${type}_${userId}_${Date.now()}`,
        type: type,
        userId: userId,
        title: title,
        message: message,
        actionUrl: '/notifications'
      });
      
      res.json({ 
        success: true, 
        message: 'Test notification sent',
        connectedUsers: Array.from(connectedUsers.keys()),
        totalConnected: connectedUsers.size
      });
    } catch (error) {
      console.error('Error sending test notification:', error);
      res.status(500).json({ error: 'Failed to send test notification' });
    }
  });

  // Public database structure and data dump to JSON endpoint (for testing)
  app.get('/api/export/json', async (req: any, res) => {
    try {
      console.log('Starting public JSON database dump...');
      
      // Fetch all data from all tables
      const [allUsers, allJobs, allProposals, allMessages, allConversations, allReviews, allDisputes, allNotifications, allJobComments, allNegotiations, allCategories, allBookings, allStripeAccounts, allJobShares, allJobReferralResponses] = await Promise.all([
        db.select().from(users),
        db.select().from(jobs),
        db.select().from(proposals),
        db.select().from(messages),
        db.select().from(conversations),
        db.select().from(reviews),
        db.select().from(paymentDisputes),
        db.select().from(notifications),
        db.select().from(jobComments),
        db.select().from(negotiations),
        db.select().from(categories),
        db.select().from(bookings),
        db.select().from(stripeAccounts),
        db.select().from(jobShares),
        db.select().from(jobReferralResponses)
      ]);

      console.log(`Public JSON Export: ${allUsers.length} users, ${allJobs.length} jobs, ${allProposals.length} proposals, ${allMessages.length} messages`);

      // Create comprehensive data structure with table schemas and data
      const databaseDump = {
        metadata: {
          exportDate: new Date().toISOString(),
          exportedBy: 'Public Export',
          database: 'MiJobs Platform',
          totalTables: 15,
          description: 'Complete database dump including all tables, structures, and data'
        },
        summary: {
          totalUsers: allUsers.length,
          totalJobs: allJobs.length,
          totalProposals: allProposals.length,
          totalMessages: allMessages.length,
          totalConversations: allConversations.length,
          totalReviews: allReviews.length,
          totalDisputes: allDisputes.length,
          totalNotifications: allNotifications.length,
          totalJobComments: allJobComments.length,
          totalNegotiations: allNegotiations.length,
          totalCategories: allCategories.length,
          totalBookings: allBookings.length,
          totalStripeAccounts: allStripeAccounts.length,
          totalJobShares: allJobShares.length,
          totalJobReferralResponses: allJobReferralResponses.length
        },
        tables: {
          users: {
            description: 'User accounts and profiles',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              firstName: 'User first name',
              lastName: 'User last name', 
              email: 'User email address',
              phone: 'User phone number',
              location: 'User location',
              profileImageUrl: 'URL to profile image',
              verified: 'Email verification status',
              role: 'User role (poster/tasker)',
              rating: 'Average user rating',
              completedJobs: 'Number of completed jobs',
              createdAt: 'Account creation timestamp'
            },
            data: allUsers
          },
          jobs: {
            description: 'Job postings and requirements',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              userId: 'Foreign key to job poster',
              title: 'Job title',
              description: 'Job description',
              category: 'Job category',
              locationType: 'Location type (in-person/remote)',
              location: 'Job location',
              budget: 'Job budget in AUD',
              timelineType: 'Timeline type (flexible/specific)',
              timelineDate: 'Target completion date',
              timeOfDay: 'Preferred time of day',
              images: 'Job images array',
              status: 'Job status',
              assignedTo: 'Foreign key to assigned tasker',
              paymentStatus: 'Payment status',
              completedBy: 'Completion status',
              acceptedProposalId: 'Foreign key to accepted proposal',
              createdAt: 'Job creation timestamp'
            },
            data: allJobs
          },
          proposals: {
            description: 'Tasker proposals for jobs',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              jobId: 'Foreign key to job',
              userId: 'Foreign key to proposing tasker',
              taskerId: 'Foreign key to tasker',
              message: 'Proposal message',
              proposedPrice: 'Proposed price in AUD',
              timeline: 'Proposed timeline',
              status: 'Proposal status',
              viewedAt: 'When proposal was viewed',
              acceptedAt: 'When proposal was accepted',
              createdAt: 'Proposal creation timestamp'
            },
            data: allProposals
          },
          messages: {
            description: 'Chat messages between users',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              conversationId: 'Foreign key to conversation',
              senderId: 'Foreign key to message sender',
              content: 'Message content',
              attachments: 'Message attachments array',
              messageType: 'Message type (text/image/file)',
              imageUrl: 'Image URL if image message',
              imageName: 'Image filename',
              readAt: 'When message was read',
              createdAt: 'Message creation timestamp'
            },
            data: allMessages
          },
          conversations: {
            description: 'Chat conversations between users',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              jobId: 'Foreign key to related job',
              posterId: 'Foreign key to job poster',
              taskerId: 'Foreign key to tasker',
              lastMessageAt: 'Timestamp of last message',
              createdAt: 'Conversation creation timestamp'
            },
            data: allConversations
          },
          reviews: {
            description: 'User reviews and ratings',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              jobId: 'Foreign key to reviewed job',
              reviewerId: 'Foreign key to reviewer',
              revieweeId: 'Foreign key to reviewee',
              rating: 'Rating value (1-5)',
              review: 'Review text',
              createdAt: 'Review creation timestamp'
            },
            data: allReviews
          },
          paymentDisputes: {
            description: 'Payment disputes and resolutions',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              jobId: 'Foreign key to disputed job',
              reporterId: 'Foreign key to dispute reporter',
              reason: 'Dispute reason',
              description: 'Dispute description',
              status: 'Dispute status',
              resolution: 'Dispute resolution',
              resolvedAt: 'Resolution timestamp',
              createdAt: 'Dispute creation timestamp'
            },
            data: allDisputes
          },
          notifications: {
            description: 'User notifications',
            structure: {
              id: 'Primary key (string)',
              type: 'Notification type',
              userId: 'Foreign key to recipient user',
              title: 'Notification title',
              message: 'Notification message',
              metadata: 'Additional notification data',
              read: 'Read status',
              jobId: 'Foreign key to related job',
              proposalId: 'Foreign key to related proposal',
              createdAt: 'Notification creation timestamp'
            },
            data: allNotifications
          },
          jobComments: {
            description: 'Comments on job postings',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              jobId: 'Foreign key to job',
              userId: 'Foreign key to commenter',
              content: 'Comment content',
              attachments: 'Comment attachments',
              parentId: 'Foreign key to parent comment',
              createdAt: 'Comment creation timestamp'
            },
            data: allJobComments
          },
          negotiations: {
            description: 'Price negotiations between users',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              proposalId: 'Foreign key to proposal',
              jobId: 'Foreign key to job',
              fromUserId: 'Foreign key to negotiation initiator',
              toUserId: 'Foreign key to negotiation recipient',
              originalPrice: 'Original proposed price',
              counterOffer: 'Counter offer amount',
              message: 'Negotiation message',
              status: 'Negotiation status',
              createdAt: 'Negotiation creation timestamp',
              updatedAt: 'Negotiation update timestamp'
            },
            data: allNegotiations
          },
          categories: {
            description: 'Job categories and service types',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              name: 'Category name',
              icon: 'Category icon',
              jobCount: 'Number of jobs in category'
            },
            data: allCategories
          },
          bookings: {
            description: 'Service booking appointments',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              clientId: 'Foreign key to client user',
              taskerId: 'Foreign key to tasker user',
              jobId: 'Foreign key to related job',
              appointmentDate: 'Scheduled appointment date',
              appointmentTime: 'Scheduled appointment time',
              packageType: 'Service package type',
              totalPrice: 'Total booking price',
              notes: 'Booking notes',
              status: 'Booking status',
              createdAt: 'Booking creation timestamp',
              updatedAt: 'Booking update timestamp'
            },
            data: allBookings
          },
          stripeAccounts: {
            description: 'Stripe Connect account information',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              userId: 'Foreign key to user',
              stripeAccountId: 'Stripe account ID',
              accountStatus: 'Account verification status',
              onboardingComplete: 'Onboarding completion status',
              chargesEnabled: 'Charges enabled status',
              payoutsEnabled: 'Payouts enabled status',
              requirementsCurrentlyDue: 'Current verification requirements',
              requirementsEventuallyDue: 'Future verification requirements',
              requirementsPastDue: 'Overdue verification requirements',
              country: 'Account country',
              currency: 'Account currency',
              email: 'Account email',
              businessType: 'Business type (individual/company)',
              createdAt: 'Account creation timestamp',
              updatedAt: 'Account update timestamp'
            },
            data: allStripeAccounts
          },
          jobShares: {
            description: 'Job sharing and referral tracking',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              jobId: 'Foreign key to shared job',
              sharerId: 'Foreign key to user sharing job',
              shareToken: 'Unique share token',
              platform: 'Sharing platform (whatsapp, facebook, etc)',
              recipientPhone: 'Recipient phone number',
              recipientEmail: 'Recipient email address',
              clicks: 'Number of link clicks',
              conversions: 'Number of conversions',
              expiresAt: 'Share link expiration',
              createdAt: 'Share creation timestamp'
            },
            data: allJobShares
          },
          jobReferralResponses: {
            description: 'Responses to job referrals',
            structure: {
              id: 'Primary key, auto-incrementing integer',
              shareId: 'Foreign key to job share',
              jobId: 'Foreign key to job',
              recipientId: 'Foreign key to recipient user',
              sharerId: 'Foreign key to sharer user',
              response: 'Response type (accepted/rejected)',
              rejectionReason: 'Reason for rejection',
              proposalId: 'Foreign key to created proposal',
              createdAt: 'Response creation timestamp'
            },
            data: allJobReferralResponses
          }
        }
      };

      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="mijobs_database_dump.json"');
      
      console.log('✅ Public JSON export completed successfully');
      res.json(databaseDump);
    } catch (error) {
      console.error('❌ Public JSON export failed:', error);
      res.status(500).json({ 
        error: 'Failed to export database',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Admin stats endpoint
















  // Get popular tradesmen
  app.get('/api/popular-tradesmen', async (req, res) => {
    try {
      const popularTradesmen = await dataStorage.getPopularTradesmen();
      res.json(popularTradesmen);
    } catch (error) {
      console.error('Error fetching popular tradesmen:', error);
      res.status(500).json({ error: 'Failed to fetch popular tradesmen' });
    }
  });

  // Simple earnings analytics for posters using existing data
  app.get('/api/earnings/simple/:userId', isAuthenticated, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const { period = 'month' } = req.query;

      // Get accepted proposals from existing jobs data
      const acceptedProposals = await db
        .select({
          id: proposals.id,
          proposedPrice: proposals.proposedPrice,
          createdAt: proposals.createdAt,
          jobId: proposals.jobId,
          jobTitle: jobs.title,
          status: proposals.status
        })
        .from(proposals)
        .innerJoin(jobs, eq(proposals.jobId, jobs.id))
        .where(
          and(
            eq(jobs.userId, userId),
            eq(proposals.status, 'accepted')
          )
        )
        .orderBy(desc(proposals.createdAt));

      // Calculate basic analytics
      const totalEarnings = acceptedProposals.reduce((sum, p) => sum + p.proposedPrice, 0);
      const totalProposals = acceptedProposals.length;
      const avgValue = totalProposals > 0 ? totalEarnings / totalProposals : 0;

      // Generate chart data for the last 30 days
      const chartData = [];
      const now = new Date();
      
      for (let i = 29; i >= 0; i--) {
        const date = new Date(now);
        date.setDate(now.getDate() - i);
        
        const dayProposals = acceptedProposals.filter(p => {
          const proposalDate = new Date(p.createdAt);
          return proposalDate.toDateString() === date.toDateString();
        });
        
        const dayEarnings = dayProposals.reduce((sum, p) => sum + p.proposedPrice, 0);
        
        chartData.push({
          date: date.toISOString().split('T')[0],
          earnings: dayEarnings,
          count: dayProposals.length,
          formattedDate: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        });
      }

      // Recent activity
      const recentActivity = acceptedProposals.slice(0, 5).map(p => ({
        id: p.id,
        amount: p.proposedPrice,
        jobTitle: p.jobTitle,
        acceptedAt: p.createdAt
      }));

      res.json({
        totalEarnings,
        totalProposals,
        avgValue,
        chartData,
        recentActivity,
        period
      });

    } catch (error) {
      console.error('Error fetching simple earnings:', error);
      res.status(500).json({ error: 'Failed to fetch earnings data' });
    }
  });

  // Unified notifications endpoint (without userId in URL)
  app.get('/api/notifications/unified', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      console.log('Fetching unified notifications for user:', userId);
      const notifications = await dataStorage.getUnifiedNotifications(userId);
      console.log('Retrieved notifications:', notifications?.length || 0, 'items');
      console.log('Sample notification:', notifications?.[0]);
      
      // Ensure we always return an array
      const result = Array.isArray(notifications) ? notifications : [];
      console.log('Sending response:', result.length, 'notifications');
      res.json(result);
    } catch (error) {
      console.error('Error fetching unified notifications:', error);
      res.status(500).json({ error: 'Failed to fetch notifications' });
    }
  });

  // Mark unified notification as read
  app.post('/api/notifications/unified/:notificationId/read', isAuthenticated, async (req: any, res) => {
    try {
      const notificationId = req.params.notificationId;
      await dataStorage.markUnifiedNotificationAsRead(notificationId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking unified notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  });

  // Mark all unified notifications as read
  app.post('/api/notifications/unified/mark-all-read', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }
      await dataStorage.markAllUnifiedNotificationsAsRead(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking all unified notifications as read:', error);
      res.status(500).json({ error: 'Failed to mark notifications as read' });
    }
  });

  // Clear all unified notifications
  app.post('/api/notifications/unified/clear', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }
      await dataStorage.clearAllUnifiedNotifications(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error clearing unified notifications:', error);
      res.status(500).json({ error: 'Failed to clear notifications' });
    }
  });



  // ==============================================
  // SUPER ADMIN ROUTES
  // ==============================================

  // Admin Stats Dashboard
  app.get('/api/admin/stats', requireSuperAdmin, async (req, res) => {
    try {
      const stats = await dataStorage.getAdminStats();
      res.json(stats);
    } catch (error) {
      console.error('Error fetching admin stats:', error);
      res.status(500).json({ error: 'Failed to fetch admin stats' });
    }
  });

  // User Management
  app.get('/api/admin/users', requireSuperAdmin, async (req, res) => {
    try {
      const { search, userType } = req.query;
      const allUsers = await dataStorage.getAllUsers();
      
      let filteredUsers = allUsers;
      if (search) {
        const searchTerm = search.toString().toLowerCase();
        filteredUsers = allUsers.filter(user => 
          user.firstName.toLowerCase().includes(searchTerm) ||
          user.lastName.toLowerCase().includes(searchTerm) ||
          user.email.toLowerCase().includes(searchTerm)
        );
      }
      
      if (userType && userType !== 'all') {
        filteredUsers = filteredUsers.filter(user => user.userType === userType);
      }
      
      res.json(filteredUsers);
    } catch (error) {
      console.error('Error fetching users:', error);
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  });

  app.put('/api/admin/users/:id/status', requireSuperAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.id);
      const { status } = req.body;
      
      await dataStorage.updateUserStatus(userId, status);
      res.json({ success: true });
    } catch (error) {
      console.error('Error updating user status:', error);
      res.status(500).json({ error: 'Failed to update user status' });
    }
  });

  app.put('/api/admin/users/:id/verify', requireSuperAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.id);
      
      await dataStorage.verifyUser(userId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error verifying user:', error);
      res.status(500).json({ error: 'Failed to verify user' });
    }
  });

  // Job Management
  app.get('/api/admin/jobs', requireSuperAdmin, async (req, res) => {
    try {
      const { search, status } = req.query;
      const allJobs = await dataStorage.getAllJobsForAdmin();
      
      let filteredJobs = allJobs;
      if (search) {
        const searchTerm = search.toString().toLowerCase();
        filteredJobs = allJobs.filter(job => 
          job.title.toLowerCase().includes(searchTerm) ||
          job.description.toLowerCase().includes(searchTerm) ||
          job.posterName.toLowerCase().includes(searchTerm)
        );
      }
      
      if (status && status !== 'all') {
        filteredJobs = filteredJobs.filter(job => job.status === status);
      }
      
      res.json(filteredJobs);
    } catch (error) {
      console.error('Error fetching jobs:', error);
      res.status(500).json({ error: 'Failed to fetch jobs' });
    }
  });

  app.delete('/api/admin/jobs/:id', requireSuperAdmin, async (req, res) => {
    try {
      const jobId = parseInt(req.params.id);
      
      await dataStorage.deleteJob(jobId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting job:', error);
      res.status(500).json({ error: 'Failed to delete job' });
    }
  });

  app.put('/api/admin/jobs/:id/status', requireSuperAdmin, async (req, res) => {
    try {
      const jobId = parseInt(req.params.id);
      const { status } = req.body;
      
      await dataStorage.updateJobStatus(jobId, status);
      res.json({ success: true });
    } catch (error) {
      console.error('Error updating job status:', error);
      res.status(500).json({ error: 'Failed to update job status' });
    }
  });

  // Payment Management
  app.get('/api/admin/payments', requireSuperAdmin, async (req, res) => {
    try {
      const { search, status } = req.query;
      const allPayments = await dataStorage.getAllPaymentsForAdmin();
      
      let filteredPayments = allPayments;
      if (search) {
        const searchTerm = search.toString().toLowerCase();
        filteredPayments = allPayments.filter(payment => 
          payment.jobTitle.toLowerCase().includes(searchTerm) ||
          payment.posterName.toLowerCase().includes(searchTerm) ||
          payment.taskerName.toLowerCase().includes(searchTerm) ||
          payment.stripePaymentIntentId.toLowerCase().includes(searchTerm)
        );
      }
      
      if (status && status !== 'all') {
        filteredPayments = filteredPayments.filter(payment => payment.status === status);
      }
      
      res.json(filteredPayments);
    } catch (error) {
      console.error('Error fetching payments:', error);
      res.status(500).json({ error: 'Failed to fetch payments' });
    }
  });

  app.get('/api/admin/payments/stats', requireSuperAdmin, async (req, res) => {
    try {
      const stats = await dataStorage.getPaymentStats();
      res.json(stats);
    } catch (error) {
      console.error('Error fetching payment stats:', error);
      res.status(500).json({ error: 'Failed to fetch payment stats' });
    }
  });

  app.post('/api/admin/payments/:id/refund', requireSuperAdmin, async (req, res) => {
    try {
      const paymentId = parseInt(req.params.id);
      
      const result = await dataStorage.processRefund(paymentId);
      res.json(result);
    } catch (error) {
      console.error('Error processing refund:', error);
      res.status(500).json({ error: 'Failed to process refund' });
    }
  });

  // Dispute Management
  app.get('/api/admin/disputes', requireSuperAdmin, async (req, res) => {
    try {
      const { search, status } = req.query;
      const allDisputes = await dataStorage.getAllDisputesForAdmin();
      
      let filteredDisputes = allDisputes;
      if (search) {
        const searchTerm = search.toString().toLowerCase();
        filteredDisputes = allDisputes.filter(dispute => 
          dispute.jobTitle.toLowerCase().includes(searchTerm) ||
          dispute.posterName.toLowerCase().includes(searchTerm) ||
          dispute.taskerName.toLowerCase().includes(searchTerm) ||
          dispute.description.toLowerCase().includes(searchTerm)
        );
      }
      
      if (status && status !== 'all') {
        filteredDisputes = filteredDisputes.filter(dispute => dispute.status === status);
      }
      
      res.json(filteredDisputes);
    } catch (error) {
      console.error('Error fetching disputes:', error);
      res.status(500).json({ error: 'Failed to fetch disputes' });
    }
  });

  app.get('/api/admin/disputes/stats', requireSuperAdmin, async (req, res) => {
    try {
      const stats = await dataStorage.getDisputeStats();
      res.json(stats);
    } catch (error) {
      console.error('Error fetching dispute stats:', error);
      res.status(500).json({ error: 'Failed to fetch dispute stats' });
    }
  });

  // Enhanced dispute management API endpoints
  
  // Add admin comment to dispute
  app.post('/api/admin/disputes/:id/comments', requireSuperAdmin, async (req, res) => {
    try {
      const disputeId = parseInt(req.params.id);
      const adminId = req.user?.id;
      const { comment, isInternal } = req.body;

      if (!comment) {
        return res.status(400).json({ error: 'Comment is required' });
      }

      const commentRecord = await db.insert(disputeAdminComments).values({
        disputeId,
        adminId,
        comment,
        isInternal: isInternal !== false // Default to internal unless explicitly set to false
      }).returning();

      res.json(commentRecord[0]);
    } catch (error) {
      console.error('Error adding dispute comment:', error);
      res.status(500).json({ error: 'Failed to add comment' });
    }
  });

  // Get dispute comments and history
  app.get('/api/admin/disputes/:id/details', requireSuperAdmin, async (req, res) => {
    try {
      const disputeId = parseInt(req.params.id);

      // Get dispute with basic details
      const dispute = await db.query.paymentDisputes.findFirst({
        where: eq(paymentDisputes.id, disputeId)
      });

      if (!dispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }

      // Get admin comments with admin details using JOIN
      const commentsResult = await db.select({
        id: disputeAdminComments.id,
        disputeId: disputeAdminComments.disputeId,
        adminId: disputeAdminComments.adminId,
        comment: disputeAdminComments.comment,
        isInternal: disputeAdminComments.isInternal,
        createdAt: disputeAdminComments.createdAt,
        adminFirstName: users.firstName,
        adminLastName: users.lastName
      })
      .from(disputeAdminComments)
      .leftJoin(users, eq(disputeAdminComments.adminId, users.id))
      .where(eq(disputeAdminComments.disputeId, disputeId))
      .orderBy(desc(disputeAdminComments.createdAt));

      // Get status history with admin details using JOIN - using correct column names
      const statusHistoryResult = await db.select({
        id: disputeStatusHistory.id,
        disputeId: disputeStatusHistory.disputeId,
        oldStatus: disputeStatusHistory.oldStatus,
        newStatus: disputeStatusHistory.newStatus,
        changedBy: disputeStatusHistory.changedBy,
        changeReason: disputeStatusHistory.changeReason,
        createdAt: disputeStatusHistory.createdAt,
        adminFirstName: users.firstName,
        adminLastName: users.lastName
      })
      .from(disputeStatusHistory)
      .leftJoin(users, eq(disputeStatusHistory.changedBy, users.id))
      .where(eq(disputeStatusHistory.disputeId, disputeId))
      .orderBy(desc(disputeStatusHistory.createdAt));

      // Transform the data to match expected format
      const comments = commentsResult.map(row => ({
        id: row.id,
        disputeId: row.disputeId,
        adminId: row.adminId,
        comment: row.comment,
        isInternal: row.isInternal,
        createdAt: row.createdAt,
        admin: {
          firstName: row.adminFirstName,
          lastName: row.adminLastName
        }
      }));

      const statusHistory = statusHistoryResult.map(row => ({
        id: row.id,
        disputeId: row.disputeId,
        previousStatus: row.oldStatus,  // Map oldStatus to previousStatus for frontend compatibility
        newStatus: row.newStatus,
        changedBy: row.changedBy,
        changeReason: row.changeReason,
        createdAt: row.createdAt,
        changedByAdmin: {
          firstName: row.adminFirstName,
          lastName: row.adminLastName
        }
      }));

      res.json({
        dispute,
        comments,
        statusHistory
      });
    } catch (error) {
      console.error('Error fetching dispute details:', error);
      res.status(500).json({ error: 'Failed to fetch dispute details' });
    }
  });

  // Update dispute status and assignment
  app.put('/api/admin/disputes/:id/status', requireSuperAdmin, async (req, res) => {
    try {
      const disputeId = parseInt(req.params.id);
      const adminId = req.user?.id;
      const { adminStatus, priorityLevel, assignedAdminId, changeReason } = req.body;

      // Get current dispute
      const currentDispute = await db.query.paymentDisputes.findFirst({
        where: eq(paymentDisputes.id, disputeId)
      });

      if (!currentDispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }

      // Update dispute
      const updatedDispute = await db.update(paymentDisputes)
        .set({
          adminStatus,
          priorityLevel,
          assignedAdminId,
          updatedAt: new Date()
        })
        .where(eq(paymentDisputes.id, disputeId))
        .returning();

      // Record status history
      if (adminStatus && adminStatus !== currentDispute.adminStatus) {
        await db.insert(disputeStatusHistory).values({
          disputeId,
          oldStatus: currentDispute.adminStatus,  // Use oldStatus instead of previousStatus
          newStatus: adminStatus,
          changedBy: adminId,
          changeReason
        });

        // Send notifications to involved parties about status change
        const dispute = updatedDispute[0];
        await broadcastNotification(dispute.posterId, {
          id: `dispute_status_${disputeId}_${Date.now()}`,
          type: 'dispute_update',
          userId: dispute.posterId,
          title: 'Dispute Status Update',
          message: `Your dispute for "${dispute.jobTitle}" has been updated to: ${adminStatus.replace(/_/g, ' ')}`,
          actionUrl: `/job/${dispute.jobId}`
        });

        await broadcastNotification(dispute.taskerId, {
          id: `dispute_status_${disputeId}_${Date.now()}_tasker`,
          type: 'dispute_update',
          userId: dispute.taskerId,
          title: 'Dispute Status Update',
          message: `The dispute for "${dispute.jobTitle}" has been updated to: ${adminStatus.replace(/_/g, ' ')}`,
          actionUrl: `/job/${dispute.jobId}`
        });
      }

      res.json(updatedDispute[0]);
    } catch (error) {
      console.error('Error updating dispute status:', error);
      res.status(500).json({ error: 'Failed to update dispute status' });
    }
  });

  // Enhanced dispute resolution with custom splits
  app.post('/api/admin/disputes/:id/resolve', requireSuperAdmin, async (req, res) => {
    try {
      const disputeId = parseInt(req.params.id);
      const adminId = req.user?.id;
      const { resolution, customSplit, resolutionType } = req.body;

      if (!resolution || !resolutionType) {
        return res.status(400).json({ error: 'Resolution and type are required' });
      }

      // Get dispute details
      const dispute = await db.query.paymentDisputes.findFirst({
        where: eq(paymentDisputes.id, disputeId)
      });

      if (!dispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }

      // Prepare custom resolution data
      let customResolutionData = null;
      if (resolutionType === 'custom' && customSplit) {
        customResolutionData = JSON.stringify({
          taskerPercentage: customSplit.taskerPercentage,
          refundPercentage: customSplit.refundPercentage,
          splitReason: customSplit.reason
        });
      }

      // Update dispute as resolved
      const updatedDispute = await db.update(paymentDisputes)
        .set({
          status: 'resolved',
          resolution,
          customResolutionData,
          resolvedBy: adminId,
          resolvedAt: new Date(),
          updatedAt: new Date()
        })
        .where(eq(paymentDisputes.id, disputeId))
        .returning();

      // Record status history
      await db.insert(disputeStatusHistory).values({
        disputeId,
        previousStatus: dispute.adminStatus || 'pending',
        newStatus: 'resolved',
        changedBy: adminId,
        changeReason: 'Dispute resolved by admin',
        metadata: JSON.stringify({
          resolutionType,
          customSplit: customSplit || null
        })
      });

      // Process payment resolution based on type
      let paymentResult = null;
      if (resolutionType === 'refund_full') {
        // Full refund to poster
        paymentResult = await dataStorage.processDisputeRefund(dispute.jobId, 100);
      } else if (resolutionType === 'release_full') {
        // Full payment to tasker
        paymentResult = await dataStorage.releaseDisputePayment(dispute.jobId);
      } else if (resolutionType === 'custom' && customSplit) {
        // Custom split
        paymentResult = await dataStorage.processCustomDisputeResolution(
          dispute.jobId, 
          customSplit.taskerPercentage, 
          customSplit.refundPercentage
        );
      }

      // Send resolution notifications
      await broadcastNotification(dispute.posterId, {
        id: `dispute_resolved_${disputeId}_${Date.now()}`,
        type: 'dispute_resolved',
        userId: dispute.posterId,
        title: 'Dispute Resolved',
        message: `Your dispute for "${dispute.jobTitle}" has been resolved. ${
          resolutionType === 'refund_full' ? 'Full refund processed.' :
          resolutionType === 'custom' ? `${customSplit?.refundPercentage}% refund processed.` :
          'Payment released to tasker.'
        }`,
        actionUrl: `/job/${dispute.jobId}`
      });

      await broadcastNotification(dispute.taskerId, {
        id: `dispute_resolved_${disputeId}_${Date.now()}_tasker`,
        type: 'dispute_resolved',
        userId: dispute.taskerId,
        title: 'Dispute Resolved',
        message: `The dispute for "${dispute.jobTitle}" has been resolved. ${
          resolutionType === 'release_full' ? 'Payment released to your account.' :
          resolutionType === 'custom' ? `${customSplit?.taskerPercentage}% payment released.` :
          'Refund processed to client.'
        }`,
        actionUrl: `/job/${dispute.jobId}`
      });

      res.json({
        dispute: updatedDispute[0],
        paymentResult
      });
    } catch (error) {
      console.error('Error resolving dispute:', error);
      res.status(500).json({ error: 'Failed to resolve dispute' });
    }
  });

  // Notification preferences API endpoints
  app.get('/api/notification-preferences', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      let preferences = await dataStorage.getNotificationPreferences(userId);
      
      // Create default preferences if none exist
      if (!preferences) {
        preferences = await dataStorage.createNotificationPreferences({
          userId,
          emailEnabled: true,
          appEnabled: true,
          smsEnabled: true,
          categoryFilters: ['all'],
          newJobNotifications: true,
          messageNotifications: true,
          proposalNotifications: true,
          paymentNotifications: true
        });
      }

      res.json(preferences);
    } catch (error) {
      console.error('Error fetching notification preferences:', error);
      res.status(500).json({ error: 'Failed to fetch notification preferences' });
    }
  });

  app.put('/api/notification-preferences', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      const updates = req.body;
      let preferences = await dataStorage.updateNotificationPreferences(userId, updates);
      
      // Create if doesn't exist
      if (!preferences) {
        preferences = await dataStorage.createNotificationPreferences({
          userId,
          ...updates
        });
      }

      res.json(preferences);
    } catch (error) {
      console.error('Error updating notification preferences:', error);
      res.status(500).json({ error: 'Failed to update notification preferences' });
    }
  });

  // Task cancellation API endpoints
  app.post('/api/jobs/:jobId/cancel', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const jobId = parseInt(req.params.jobId);
      const { reason, description, proposalId } = req.body;

      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Get job to determine user role
      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      // Determine user role and permission
      let userRole: string;
      if (job.userId === userId) {
        userRole = 'poster';
      } else if (job.assignedTaskerId === userId) {
        userRole = 'tasker';
      } else {
        return res.status(403).json({ error: 'You are not authorized to cancel this job' });
      }

      // Check if job can be cancelled (not already completed)
      if (job.status === 'completed') {
        return res.status(400).json({ error: 'Cannot cancel a completed job' });
      }

      // Create cancellation request
      const cancellation = await dataStorage.createTaskCancellation({
        jobId,
        proposalId: proposalId || null,
        cancelledByUserId: userId,
        cancelledByRole: userRole,
        cancellationReason: reason,
        cancellationDescription: description,
        status: 'pending'
      });

      res.json(cancellation);
    } catch (error) {
      console.error('Error creating task cancellation:', error);
      res.status(500).json({ error: 'Failed to create cancellation request' });
    }
  });

  app.get('/api/jobs/:jobId/cancellations', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const jobId = parseInt(req.params.jobId);

      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      // Check if user has access to this job
      const job = await dataStorage.getJob(jobId);
      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (job.userId !== userId && job.assignedTaskerId !== userId) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const cancellations = await dataStorage.getTaskCancellationsForJob(jobId);
      res.json(cancellations);
    } catch (error) {
      console.error('Error fetching task cancellations:', error);
      res.status(500).json({ error: 'Failed to fetch cancellations' });
    }
  });

  app.put('/api/cancellations/:id/process', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const cancellationId = parseInt(req.params.id);
      const { approved } = req.body;

      if (!userId) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      const cancellation = await dataStorage.processTaskCancellation(cancellationId, approved, userId);
      if (!cancellation) {
        return res.status(404).json({ error: 'Cancellation not found' });
      }

      res.json(cancellation);
    } catch (error) {
      console.error('Error processing task cancellation:', error);
      res.status(500).json({ error: 'Failed to process cancellation' });
    }
  });

  // ===== MONETIZATION SYSTEM API ENDPOINTS =====
  
  // Feature flags management (admin only)
  app.get('/api/admin/feature-flags', requireSuperAdmin, async (req: any, res) => {
    try {
      const { FeatureFlagService } = await import("./services/FeatureFlagService");
      const { MonetizationInitService } = await import("./services/MonetizationInitService");
      
      const status = await MonetizationInitService.getSystemStatus();
      console.log('📊 Feature flags status fetched successfully');
      res.json(status);
    } catch (error) {
      console.error('Error fetching feature flags:', error);
      res.status(500).json({ error: 'Failed to fetch feature flags' });
    }
  });

  app.post('/api/admin/feature-flags/:flagName', requireSuperAdmin, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const { flagName } = req.params;
      const { enabled } = req.body;

      const { FeatureFlagService } = await import("./services/FeatureFlagService");
      await FeatureFlagService.setFlag(flagName, enabled, userId);

      console.log(`🎛️ Admin ${userId} ${enabled ? 'enabled' : 'disabled'} feature flag: ${flagName}`);
      res.json({ success: true, flagName, enabled });
    } catch (error) {
      console.error('Error updating feature flag:', error);
      res.status(500).json({ error: 'Failed to update feature flag' });
    }
  });

  // Wallet management endpoints
  app.get('/api/wallet/balance', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { WalletService } = await import("./services/WalletService");
      const balance = await WalletService.getBalance(userId);
      
      res.json({ balance, balanceFormatted: `$${Math.round(balance)}` });
    } catch (error) {
      console.error('Error fetching wallet balance:', error);
      res.status(500).json({ error: 'Failed to fetch wallet balance' });
    }
  });

  app.get('/api/wallet/transactions', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { WalletService } = await import("./services/WalletService");
      const transactions = await WalletService.getTransactionHistory(userId, 50);
      
      res.json(transactions);
    } catch (error) {
      console.error('Error fetching wallet transactions:', error);
      res.status(500).json({ error: 'Failed to fetch transactions' });
    }
  });

  // Progressive Stripe Setup - Pending Earnings endpoint
  app.get('/api/stripe-setup/pending-earnings', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      // Get user's Stripe setup status
      const user = await dataStorage.getUser(userId);
      const hasStripeSetup = user?.stripeConnectAccountId && user?.stripeConnectChargesEnabled;
      
      // If user has setup complete, return empty
      if (hasStripeSetup) {
        return res.json({
          totalAmount: 0,
          completedJobs: [],
          acceptedProposals: []
        });
      }

      // Get completed jobs waiting for payment
      const completedJobs = await db.select({
        id: jobs.id,
        title: jobs.title,
        finalPrice: jobs.finalPrice,
        budget: jobs.budget,
        completedAt: jobs.completedAt,
        status: jobs.status,
        paymentStatus: jobs.paymentStatus
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.assignedTaskerId, userId),
          or(
            eq(jobs.status, 'completed_by_tasker'),
            eq(jobs.status, 'completed')
          ),
          or(
            eq(jobs.paymentStatus, 'pending'),
            isNull(jobs.paymentStatus)
          )
        )
      );

      // Get accepted proposals waiting for setup
      const acceptedProposals = await db.select({
        id: proposals.id,
        jobId: proposals.jobId,
        proposedPrice: proposals.proposedPrice,
        acceptedAt: proposals.acceptedAt,
        setupStatus: proposals.setupStatus,
        jobTitle: jobs.title
      })
      .from(proposals)
      .innerJoin(jobs, eq(proposals.jobId, jobs.id))
      .where(
        and(
          eq(proposals.userId, userId),
          eq(proposals.status, 'accepted'),
          eq(proposals.setupStatus, 'requires_setup')
        )
      );

      // Calculate total pending amount
      const completedJobsAmount = completedJobs.reduce((sum, job) => 
        sum + (job.finalPrice || job.budget || 0), 0);
      const proposalsAmount = acceptedProposals.reduce((sum, proposal) => 
        sum + (proposal.proposedPrice || 0), 0);
      
      const totalAmount = completedJobsAmount + proposalsAmount;

      res.json({
        totalAmount,
        completedJobs: completedJobs.map(job => ({
          id: job.id,
          title: job.title,
          amount: job.finalPrice || job.budget || 0,
          completedAt: job.completedAt?.toISOString(),
          status: job.status
        })),
        acceptedProposals: acceptedProposals.map(proposal => ({
          id: proposal.id,
          jobTitle: proposal.jobTitle,
          amount: proposal.proposedPrice || 0,
          acceptedAt: proposal.acceptedAt?.toISOString(),
          requiresSetup: true
        }))
      });
    } catch (error) {
      console.error('Error fetching pending earnings:', error);
      res.status(500).json({ error: 'Failed to fetch pending earnings' });
    }
  });

  // Referral system endpoints
  app.get('/api/referrals/stats', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { RewardsService } = await import("./services/RewardsService");
      const stats = await RewardsService.getReferralStats(userId);
      
      res.json(stats);
    } catch (error) {
      console.error('Error fetching referral stats:', error);
      res.status(500).json({ error: 'Failed to fetch referral stats' });
    }
  });

  app.post('/api/referrals/generate-code', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { RewardsService } = await import("./services/RewardsService");
      const referralCode = await RewardsService.ensureReferralCode(userId);
      
      res.json({ referralCode });
    } catch (error) {
      console.error('Error generating referral code:', error);
      res.status(500).json({ error: 'Failed to generate referral code' });
    }
  });

  // Voucher system endpoints
  app.post('/api/vouchers/validate', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { code, orderAmount } = req.body;
      
      const { VoucherService } = await import("./services/VoucherService");
      const validation = await VoucherService.validateVoucher(code, userId, orderAmount);
      
      res.json(validation);
    } catch (error) {
      console.error('Error validating voucher:', error);
      res.status(500).json({ error: 'Failed to validate voucher' });
    }
  });

  // Tier system endpoints
  app.get('/api/tiers/info', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { TierService } = await import("./services/TierService");
      const tierInfo = TierService.getTierInfo();
      const commissionRate = await TierService.getCommissionRate(userId);
      
      const user = await dataStorage.getUser(userId);
      const currentTier = user?.currentTier || 'bronze';
      
      res.json({
        currentTier,
        commissionRate,
        tierInfo,
      });
    } catch (error) {
      console.error('Error fetching tier info:', error);
      res.status(500).json({ error: 'Failed to fetch tier info' });
    }
  });

  // Tier validation and update endpoint
  app.post('/api/tiers/validate', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { TierValidationService } = await import("./services/TierValidationService");
      const result = await TierValidationService.validateAndUpdateTier(userId);
      
      console.log(`🎯 Tier validation completed for user ${userId}:`, {
        previousTier: result.previousTier,
        newTier: result.newTier,
        updated: result.updated,
        completionRate: result.metrics.completionRate + '%',
        qualifiesForSilver: result.metrics.qualifiesForSilver,
        qualifiesForGold: result.metrics.qualifiesForGold
      });
      
      res.json(result);
    } catch (error) {
      console.error('Error validating tier:', error);
      res.status(500).json({ error: 'Failed to validate tier' });
    }
  });

  // Get detailed tier metrics for a user
  app.get('/api/tiers/metrics', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { TierValidationService } = await import("./services/TierValidationService");
      const metrics = await TierValidationService.getUserMetrics(userId);
      
      res.json(metrics);
    } catch (error) {
      console.error('Error fetching tier metrics:', error);
      res.status(500).json({ error: 'Failed to fetch tier metrics' });
    }
  });

  // Monetization system status (public endpoint for UI)
  app.get('/api/monetization/status', async (req, res) => {
    try {
      const { MonetizationInitService } = await import("./services/MonetizationInitService");
      const status = await MonetizationInitService.getSystemStatus();
      
      res.json(status);
    } catch (error) {
      console.error('Error fetching monetization status:', error);
      res.status(500).json({ error: 'Failed to fetch monetization status' });
    }
  });

  // Wallet API endpoints - Fixed implementation
  app.get('/api/wallet/:userId/balance', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const requestingUserId = req.user?.id;

      // Users can only view their own wallet balance
      if (userId !== requestingUserId) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const user = await dataStorage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({
        balance: user.walletBalance || 0,
        formattedBalance: `$${Math.floor((user.walletBalance || 0) / 100)}`,
        currency: 'AUD'
      });
    } catch (error) {
      console.error('Error fetching wallet balance:', error);
      res.status(500).json({ error: 'Failed to fetch wallet balance' });
    }
  });

  app.get('/api/wallet/:userId/transactions', isAuthenticated, async (req: any, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const requestingUserId = req.user?.id;

      // Users can only view their own transactions
      if (userId !== requestingUserId) {
        return res.status(403).json({ error: 'Access denied' });
      }

      // Import WalletService dynamically to avoid circular dependencies
      const { WalletService } = await import("./services/WalletService");
      const transactions = await WalletService.getTransactionHistory(userId);

      res.json(transactions);
    } catch (error) {
      console.error('Error fetching wallet transactions:', error);
      res.status(500).json({ error: 'Failed to fetch wallet transactions' });
    }
  });

  // Feature flag management endpoints (admin only)
  app.post('/api/admin/feature-flags/:flag/toggle', isAuthenticated, async (req: any, res) => {
    try {
      const { flag } = req.params;
      const { enabled } = req.body;
      const userId = req.user?.id;

      // Basic admin check - in production, you'd have proper role-based access
      const user = await dataStorage.getUser(userId);
      if (!user || user.email !== 'amol@kingaru.com.au') {
        return res.status(403).json({ error: 'Admin access required' });
      }

      const { FeatureFlagService } = await import("./services/FeatureFlagService");
      await FeatureFlagService.setFlag(flag, enabled, userId);

      console.log(`🎛️ Feature flag ${flag} ${enabled ? 'ENABLED' : 'DISABLED'} by admin ${user.email}`);

      res.json({ 
        success: true, 
        flag, 
        enabled,
        message: `Feature ${flag} ${enabled ? 'enabled' : 'disabled'} successfully`
      });
    } catch (error) {
      console.error('Error toggling feature flag:', error);
      res.status(500).json({ error: 'Failed to toggle feature flag' });
    }
  });

  // ==============================================
  // PUSH NOTIFICATION API ENDPOINTS
  // ==============================================

  // Get VAPID public key for client subscription
  app.get('/api/push/vapid-key', async (req, res) => {
    try {
      const { pushNotificationServer } = await import('./push-notifications');
      const publicKey = pushNotificationServer.getPublicKey();
      res.json({ publicKey });
    } catch (error) {
      console.error('Failed to get VAPID public key:', error);
      res.status(500).json({ error: 'Failed to get VAPID key' });
    }
  });

  // Subscribe to push notifications
  app.post('/api/push/subscribe', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const { subscription } = req.body;

      if (!userId || !subscription) {
        return res.status(400).json({ error: 'Missing userId or subscription' });
      }

      const { pushNotificationServer } = await import('./push-notifications');
      await pushNotificationServer.subscribe(userId, subscription);

      console.log(`✅ Push subscription registered for user ${userId} via pushNotificationServer`);
      res.json({ success: true });
    } catch (error) {
      console.error('Failed to subscribe to push notifications:', error);
      res.status(500).json({ error: 'Failed to subscribe to push notifications' });
    }
  });

  // Unsubscribe from push notifications
  app.post('/api/push/unsubscribe', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;

      if (!userId) {
        return res.status(400).json({ error: 'Missing userId' });
      }

      await db.delete(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId));

      console.log(`✅ Push subscription removed for user ${userId}`);
      res.json({ success: true });
    } catch (error) {
      console.error('Failed to unsubscribe from push notifications:', error);
      res.status(500).json({ error: 'Failed to unsubscribe from push notifications' });
    }
  });

  // Send test notification (for development)
  app.post('/api/push/test', isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user?.id;
      const { title, body } = req.body;

      if (!userId || !title || !body) {
        return res.status(400).json({ error: 'Missing required fields' });
      }

      const { pushNotificationServer } = await import('./push-notifications');
      const success = await pushNotificationServer.sendToUser(userId, {
        title,
        body,
        type: 'test',
        tag: 'test-notification'
      });

      console.log(`📱 Test push notification sent to user ${userId}: ${title}, success: ${success}`);
      res.json({ success, message: success ? 'Test notification sent successfully' : 'Failed to send test notification' });
    } catch (error) {
      console.error('Failed to send test notification:', error);
      res.status(500).json({ error: 'Failed to send test notification' });
    }
  });

  // Admin endpoint to send test notification to any user (development only)
  app.post('/api/admin/push/test-user', requireSuperAdmin, async (req: any, res) => {
    try {
      const { userId, title, body } = req.body;

      if (!userId || !title || !body) {
        return res.status(400).json({ error: 'Missing required fields: userId, title, body' });
      }

      // Check if user exists
      const userExists = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (userExists.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Check if user has push subscriptions
      const subscriptions = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
      
      if (subscriptions.length === 0) {
        return res.json({ 
          success: false, 
          message: `User ${userExists[0].email} has not subscribed to push notifications yet. They need to visit /push-test and subscribe first.`,
          userEmail: userExists[0].email,
          subscriptionCount: 0
        });
      }

      console.log(`📱 Admin test push notification for user ${userId} (${userExists[0].email}): ${title}`);
      
      // For now, log the successful attempt
      res.json({ 
        success: true, 
        message: `Test notification queued for ${userExists[0].email}`,
        userEmail: userExists[0].email,
        subscriptionCount: subscriptions.length,
        note: 'Webpush implementation pending - notification logged for now'
      });
    } catch (error) {
      console.error('Failed to send admin test notification:', error);
      res.status(500).json({ error: 'Failed to send admin test notification' });
    }
  });

  // Force logout all active users (admin only)
  app.post('/api/admin/force-logout-all', requireSuperAdmin, async (req: any, res) => {
    try {
      console.log('🚨 [ADMIN] Force logout all users requested by admin:', req.user?.email);
      
      // Clear all sessions from the sessions table
      const result = await db.execute(`DELETE FROM sessions`);
      const clearedSessions = result.rowCount || 0;
      
      console.log(`✅ [ADMIN] Successfully cleared ${clearedSessions} active sessions`);
      console.log('🔄 [ADMIN] All users will be required to re-authenticate on next request');
      
      res.json({ 
        success: true, 
        message: `Successfully logged out all active users. ${clearedSessions} sessions cleared.`,
        clearedSessions,
        timestamp: new Date().toISOString(),
        adminUser: req.user?.email
      });
    } catch (error) {
      console.error('❌ [ADMIN] Failed to force logout all users:', error);
      res.status(500).json({ 
        error: 'Failed to force logout all users',
        message: error instanceof Error ? error.message : 'Unknown error occurred'
      });
    }
  });

  // =============================================================================
  // SMS TEST ENDPOINT
  // =============================================================================

  // Test SMS functionality
  app.post('/api/test/sms', async (req, res) => {
    try {
      const { phoneNumber, message } = req.body;
      
      if (!phoneNumber || !message) {
        return res.status(400).json({ 
          error: 'Missing phoneNumber or message',
          received: req.body 
        });
      }

      console.log(`🧪 SMS Test requested for: ${phoneNumber}`);
      console.log(`📱 Message: ${message}`);
      
      // Import SMS service
      const { smsService } = await import('./services/sms-service.js');
      
      // Check service status first
      const status = smsService.getStatus();
      console.log('📊 SMS Service Status:', status);
      
      if (!status.enabled) {
        return res.status(500).json({
          error: 'SMS service is not enabled',
          status: status,
          message: 'Check TWILIO credentials in environment'
        });
      }

      // Send test SMS
      const success = await smsService.sendSMS(phoneNumber, message);
      
      if (success) {
        console.log('✅ SMS sent successfully!');
        res.json({ 
          success: true, 
          message: 'SMS sent successfully',
          phoneNumber: phoneNumber,
          serviceStatus: status
        });
      } else {
        console.log('❌ SMS failed to send');
        res.status(500).json({ 
          success: false, 
          message: 'Failed to send SMS - check server logs',
          serviceStatus: status
        });
      }
      
    } catch (error) {
      console.error('❌ SMS test endpoint error:', error);
      res.status(500).json({ 
        error: 'SMS test failed', 
        details: error.message 
      });
    }
  });

  return server;
}