import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { loadStripe } from '@stripe/stripe-js';
import { Elements } from '@stripe/react-stripe-js';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { apiRequest } from '@/lib/queryClient';
import { Shield, CheckCircle, AlertTriangle } from 'lucide-react';
import { StripePaymentForm } from './stripe-payment-form';

const stripePromise = loadStripe(import.meta.env.VITE_STRIPE_PUBLIC_KEY || '');

interface PaymentWorkflowProps {
  proposal?: any;
  job?: any;
  proposalId?: number;
  proposalPrice?: number;
  jobTitle?: string;
  taskerName?: string;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

export function PaymentWorkflow({ 
  proposal, 
  job, 
  proposalId, 
  proposalPrice, 
  jobTitle, 
  taskerName, 
  isOpen, 
  onClose, 
  onSuccess 
}: PaymentWorkflowProps) {
  const [paymentStep, setPaymentStep] = useState<'payment' | 'processing' | 'success' | 'error'>('payment');
  const [clientSecret, setClientSecret] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [isInitializing, setIsInitializing] = useState(false);
  const [walletInfo, setWalletInfo] = useState<{
    walletApplied: number;
    originalAmount: number;
    finalChargeAmount: number;
    fullyCoveredByWallet?: boolean;
  } | null>(null);
  
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Handle both old and new prop patterns
  const finalProposal = proposal || { 
    id: proposalId, 
    proposedPrice: proposalPrice,
    taskerName: taskerName 
  };
  const finalJob = job || proposal?.job || { title: jobTitle };

  // Early return if we don't have the required data
  if ((!proposal && !proposalId) || (!finalJob?.title && !job && !jobTitle)) {
    console.log('❌ PaymentWorkflow early return - missing data:', {
      hasProposal: !!proposal,
      hasProposalId: !!proposalId,
      hasJob: !!job,
      hasJobTitle: !!jobTitle,
      hasJobFromProposal: !!proposal?.job,
      finalProposal,
      finalJob
    });
    return null;
  }

  console.log('✅ PaymentWorkflow rendering with data:', {
    isOpen,
    proposal: finalProposal,
    job: finalJob
  });

  const calculateFees = (amountInCents: number) => {
    // Ensure amount is a valid number (already in cents)
    const validAmountInCents = Number(amountInCents) || 0;
    // Convert to dollars for display calculations
    const validAmountInDollars = validAmountInCents / 100;
    // NOTE: This is a client-side preview calculation
    // The actual commission rate is determined server-side based on the tasker's tier
    // Default to Bronze tier commission rate (12%) for preview
    const platformFee = Math.round(validAmountInDollars * 0.12 * 100) / 100; // Keep 2 decimal places
    const taskerEarnings = Math.round((validAmountInDollars - platformFee) * 100) / 100; // Keep 2 decimal places
    return { platformFee, taskerEarnings };
  };

  // PERFORMANCE OPTIMIZATION - Prevents excessive payment intent creation calls
  // This timing is critical for all proposals - maintains 2-3 second processing time
  useEffect(() => {
    if (isOpen && paymentStep === 'payment') {
      setClientSecret(''); // Clear any cached client secret
      // CRITICAL: Small delay prevents multiple rapid calls that caused 20s+ delays
      const timer = setTimeout(() => {
        createPaymentIntent();
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [isOpen, paymentStep]);

  const createPaymentIntent = async () => {
    try {
      setIsInitializing(true);
      console.log('💳 Starting OPTIMIZED payment workflow - Universal Performance Fix Applied...');
      
      // Quick client-side validation
      const amountInCents = Math.round(finalProposal.proposedPrice);
      const STRIPE_MAX_AMOUNT = 48899899; // $488,998.99 maximum in cents
      
      if (amountInCents > STRIPE_MAX_AMOUNT) {
        setPaymentStep('error');
        setErrorMessage(`Payment amount $${(amountInCents / 100).toFixed(2)} exceeds the maximum limit of $488,998.99 AUD. Please contact support for large payments.`);
        return;
      }
      
      // Optimized payment intent creation with faster processing
      const response = await fetch('/api/create-payment-intent', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache'
        },
        credentials: 'include',
        body: JSON.stringify({
          amount: amountInCents,
          proposalId: finalProposal.id
        })
      });

      if (!response.ok) {
        const error = await response.json();
        console.error('❌ Payment intent creation failed:', error);
        
        // If authentication failed, ask user to refresh
        if (response.status === 401) {
          setPaymentStep('error');
          setErrorMessage('Authentication expired. Please refresh the page and try again.');
          return;
        }
        
        throw new Error(error.error || 'Failed to create payment intent');
      }

      const result = await response.json();
      console.log('✅ Payment intent created successfully');
      
      // Handle wallet information
      if (result.fullyCoveredByWallet) {
        setWalletInfo({
          walletApplied: result.walletApplied,
          originalAmount: finalProposal.proposedPrice,
          finalChargeAmount: 0,
          fullyCoveredByWallet: true
        });
        // Payment is fully covered by wallet, skip payment form
        setPaymentStep('success');
        if (onSuccess) {
          onSuccess();
        }
        return;
      }
      
      // Set wallet info for partial payment
      setWalletInfo({
        walletApplied: result.walletApplied || 0,
        originalAmount: result.originalAmount || finalProposal.proposedPrice,
        finalChargeAmount: result.finalChargeAmount || result.amount
      });
      
      setClientSecret(result.clientSecret);
    } catch (error: any) {
      console.error('Payment intent error:', error);
      setPaymentStep('error');
      setErrorMessage(error.message || 'Failed to initialize payment. Please try again.');
    } finally {
      setIsInitializing(false);
    }
  };

  const acceptProposalMutation = useMutation({
    mutationFn: async (paymentIntentId: string) => {
      // Check if this is a negotiation acceptance
      if (finalProposal.isNegotiation && finalProposal.negotiationId) {
        console.log('🤝 Processing negotiation acceptance with payment...');
        const response = await apiRequest('POST', `/api/proposals/${finalProposal.id}/accept-negotiation`, {
          negotiationId: finalProposal.negotiationId,
          finalPrice: finalProposal.finalPrice,
          paymentMethodId: paymentIntentId
        });
        return response.json();
      } else {
        // Regular proposal acceptance
        const response = await apiRequest('PATCH', `/api/proposals/${finalProposal.id}/accept`, {
          paymentMethodId: paymentIntentId
        });
        return response.json();
      }
    },
    onSuccess: (data) => {
      if (data.paymentSecured) {
        setPaymentStep('success');
        toast({
          title: "Payment Secured!",
          description: "Your payment has been processed and the tasker has been notified.",
        });
        queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
        queryClient.invalidateQueries({ queryKey: ["/api/proposals"] });
        
        if (onSuccess) {
          onSuccess();
        }
        
        setTimeout(() => {
          onClose();
          resetState();
        }, 3000);
      } else {
        setPaymentStep('error');
        setErrorMessage('Payment processing incomplete. Please try again.');
      }
    },
    onError: (error: any) => {
      console.error('❌ Proposal acceptance error:', error);
      
      // Handle error cases
      setPaymentStep('error');
      setErrorMessage(error.message || 'Failed to process payment. Please try again.');
    }
  });

  const handlePaymentSuccess = (paymentIntentId: string) => {
    console.log(`✅ Stripe payment succeeded: ${paymentIntentId}`);
    acceptProposalMutation.mutate(paymentIntentId);
  };

  const handlePaymentError = (error: string) => {
    setPaymentStep('error');
    setErrorMessage(error);
  };

  const resetState = () => {
    setPaymentStep('payment');
    setClientSecret('');
    setErrorMessage('');
    setWalletInfo(null);
  };

  const { platformFee, taskerEarnings } = calculateFees(finalProposal.proposedPrice);

  if (!isOpen) {
    console.log('❌ PaymentWorkflow not rendering - isOpen is false');
    return null;
  }

  console.log('✅ PaymentWorkflow about to render modal');

  const modalContent = (
    <div 
      className="payment-modal-overlay" 
      style={{ 
        position: 'fixed',
        top: '0px',
        left: '0px',
        right: '0px',
        bottom: '0px',
        zIndex: 99999,
        backgroundColor: 'rgba(0, 0, 0, 0.8)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px'
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div 
        className="payment-modal-content"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center mb-4">
          <div className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-green-600" />
            <h2 className="text-lg font-semibold">Secure Payment Processing</h2>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700 text-xl">
            ✕
          </button>
        </div>
        <p className="text-gray-600 mb-6">
          Complete your secure payment to hire the tasker and protect your funds in escrow.
        </p>

        {paymentStep === 'payment' && (
          <div className="space-y-4 sm:space-y-6 pb-4 sm:pb-6">
            {/* Job and Proposal Summary */}
            <Card>
              <CardContent className="p-4">
                <h3 className="font-semibold mb-3">Proposal Summary</h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between">
                    <span>Job:</span>
                    <span className="font-medium">{finalJob.title}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Tasker:</span>
                    <span className="font-medium">{finalProposal.taskerName || taskerName}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Timeline:</span>
                    <span>As agreed</span>
                  </div>
                  <hr className="my-2" />
                  <div className="flex justify-between text-base font-semibold">
                    <span>Total Amount:</span>
                    <span>${((Number(finalProposal.proposedPrice) || 0) / 100).toFixed(2)} AUD</span>
                  </div>
                  
                  {/* Wallet Balance Application */}
                  {walletInfo && walletInfo.walletApplied > 0 && (
                    <>
                      <div className="flex justify-between text-sm text-green-600 bg-green-50 px-2 py-1 rounded">
                        <span>Wallet Credit Applied:</span>
                        <span>-${(walletInfo.walletApplied / 100).toFixed(2)} AUD</span>
                      </div>
                      {walletInfo.fullyCoveredByWallet ? (
                        <div className="flex justify-between text-base font-semibold text-green-600">
                          <span>Amount to Pay:</span>
                          <span>$0.00 AUD</span>
                        </div>
                      ) : (
                        <div className="flex justify-between text-base font-semibold text-blue-600">
                          <span>Amount to Pay:</span>
                          <span>${(walletInfo.finalChargeAmount / 100).toFixed(2)} AUD</span>
                        </div>
                      )}
                    </>
                  )}
                  
                  <div className="flex justify-between text-sm text-muted-foreground">
                    <span>Platform Fee (12%):</span>
                    <span>-${platformFee.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm text-muted-foreground">
                    <span>Tasker Earnings:</span>
                    <span>${taskerEarnings.toFixed(2)}</span>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Security Notice */}
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
              <div className="flex items-start gap-3">
                <Shield className="h-5 w-5 text-blue-600 mt-0.5" />
                <div className="text-sm">
                  <p className="font-medium text-blue-900">Payment Protection</p>
                  <p className="text-blue-700">
                    Your payment is held securely until the task is completed. You can release payment or raise a dispute if needed.
                  </p>
                </div>
              </div>
            </div>

            {/* Loading State */}
            {isInitializing && (
              <div className="flex items-center justify-center py-8">
                <div className="text-center">
                  <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto mb-3"></div>
                  <p className="text-sm text-gray-600">Initializing secure payment...</p>
                  <p className="text-xs text-gray-500 mt-1">This should only take a moment</p>
                </div>
              </div>
            )}

            {/* Stripe Elements Payment Form */}
            {!isInitializing && clientSecret && (
              <Elements stripe={stripePromise} options={{ clientSecret }}>
                <StripePaymentForm
                  clientSecret={clientSecret}
                  onSuccess={handlePaymentSuccess}
                  onError={handlePaymentError}
                  disabled={acceptProposalMutation.isPending}
                  amount={Number(finalProposal.proposedPrice) || 0}
                />
              </Elements>
            )}

            {!clientSecret && (
              <div className="text-center py-4">
                <div className="animate-spin w-8 h-8 border-4 border-primary border-t-transparent rounded-full mx-auto" />
                <p className="text-sm text-muted-foreground mt-2">Initializing secure payment...</p>
              </div>
            )}
          </div>
        )}

        {paymentStep === 'success' && (
          <div className="text-center py-8 space-y-4">
            <CheckCircle className="h-12 w-12 text-green-600 mx-auto" />
            <div>
              <h3 className="text-lg font-semibold text-green-900">
                {walletInfo?.fullyCoveredByWallet ? 'Payment Completed with Wallet!' : 'Payment Secured!'}
              </h3>
              <p className="text-green-700 text-sm mt-1">
                {walletInfo?.fullyCoveredByWallet 
                  ? `Payment of $${((walletInfo.walletApplied) / 100).toFixed(2)} AUD was completed using your wallet balance. The tasker has been notified and will begin work.`
                  : 'Your payment has been processed successfully. The tasker has been notified and will begin work.'
                }
              </p>
              {walletInfo && walletInfo.walletApplied > 0 && !walletInfo.fullyCoveredByWallet && (
                <p className="text-green-600 text-xs mt-2">
                  $${(walletInfo.walletApplied / 100).toFixed(2)} AUD wallet credit was applied to this payment.
                </p>
              )}
            </div>
            <div className="text-xs text-muted-foreground">
              Closing automatically...
            </div>
          </div>
        )}

        {paymentStep === 'error' && (
          <div className="text-center py-8 space-y-4">
            <AlertTriangle className="h-12 w-12 text-red-600 mx-auto" />
            <div>
              <h3 className="text-lg font-semibold text-red-900">Payment Failed</h3>
              <p className="text-red-700 text-sm mt-1">
                {errorMessage}
              </p>
            </div>
            <div className="flex gap-2 justify-center">
              <Button
                onClick={() => {
                  if (errorMessage.includes('refresh') || errorMessage.includes('Authentication')) {
                    window.location.reload();
                  } else {
                    resetState();
                  }
                }}
                variant="outline"
              >
                {errorMessage.includes('refresh') || errorMessage.includes('Authentication') ? 'Refresh Page' : 'Try Again'}
              </Button>
              <Button onClick={onClose}>Close</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  // Use portal to render modal directly to document.body
  return createPortal(modalContent, document.body);
}