import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { 
  CreditCard, 
  AlertTriangle, 
  Clock, 
  CheckCircle, 
  ArrowRight,
  DollarSign,
  X
} from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { formatCurrency } from '@/lib/currency';

interface PendingEarnings {
  totalAmount: number;
  completedJobs: Array<{
    id: number;
    title: string;
    amount: number;
    completedAt: string;
    status: string;
  }>;
  acceptedProposals: Array<{
    id: number;
    jobTitle: string;
    amount: number;
    acceptedAt: string;
    requiresSetup: boolean;
  }>;
}

interface StripeAccountStatus {
  hasAccount: boolean;
  accountId?: string;
  onboardingComplete?: boolean;
  chargesEnabled?: boolean;
  payoutsEnabled?: boolean;
  requirementsCurrentlyDue?: string[];
  requirementsPastDue?: string[];
  accountStatus?: string;
}

interface StripeSetupNotificationProps {
  className?: string;
  variant?: 'banner' | 'card' | 'compact';
  showPendingEarnings?: boolean;
  onSetupComplete?: () => void;
  userRole?: string; // Only show for taskers
}

export function StripeSetupNotification({ 
  className = "", 
  variant = 'card',
  showPendingEarnings = true,
  onSetupComplete,
  userRole 
}: StripeSetupNotificationProps) {
  const [dismissed, setDismissed] = useState(false);
  const { user } = useAuth();

  // Fetch Stripe Connect account status using the same endpoint as payments tab
  const { data: accountStatus } = useQuery<StripeAccountStatus>({
    queryKey: ['/api/stripe/connect/account-status'],
    enabled: !!user,
    retry: 2,
  });

  // Check if user has completed Stripe Connect setup (same logic as payments tab)
  const hasStripeSetup = accountStatus?.hasAccount && accountStatus?.onboardingComplete;

  // Fetch pending earnings data
  const { data: pendingEarnings, isLoading } = useQuery<PendingEarnings>({
    queryKey: ['/api/stripe-setup/pending-earnings'],
    enabled: !hasStripeSetup && showPendingEarnings,
    retry: 2,
  });

  // Don't show if user has setup complete, notification is dismissed, or user is not a tasker
  if (hasStripeSetup || dismissed || (userRole && userRole !== 'tasker')) {
    return null;
  }

  const handleSetupClick = () => {
    // Navigate to dedicated Stripe setup page
    window.location.href = '/stripe-setup';
  };

  const totalPendingAmount = pendingEarnings?.totalAmount || 0;
  const hasEarnings = totalPendingAmount > 0;

  if (variant === 'banner') {
    return (
      <Alert className={`border-orange-200 bg-orange-50 dark:bg-orange-950 dark:border-orange-800 ${className}`}>
        <AlertTriangle className="h-4 w-4 text-orange-600" />
        <AlertDescription className="flex items-center justify-between w-full">
          <div className="flex items-center gap-2">
            <span className="text-orange-800 dark:text-orange-200">
              Complete your payment setup to receive earnings
            </span>
            {hasEarnings && (
              <Badge variant="secondary" className="bg-orange-100 text-orange-800">
                {formatCurrency(totalPendingAmount)} pending
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button 
              size="sm" 
              onClick={handleSetupClick}
              className="bg-orange-600 hover:bg-orange-700 text-white"
            >
              Complete Setup
              <ArrowRight className="h-4 w-4 ml-1" />
            </Button>
            <Button 
              size="sm" 
              variant="ghost" 
              onClick={() => setDismissed(true)}
              className="text-orange-600 hover:text-orange-700"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    );
  }

  if (variant === 'compact') {
    return (
      <div className={`flex items-center gap-3 p-3 bg-orange-50 dark:bg-orange-950 rounded-lg border border-orange-200 dark:border-orange-800 ${className}`}>
        <CreditCard className="h-5 w-5 text-orange-600" />
        <div className="flex-1">
          <p className="text-sm font-medium text-orange-800 dark:text-orange-200">
            Payment setup required
          </p>
          {hasEarnings && (
            <p className="text-xs text-orange-600 dark:text-orange-300">
              {formatCurrency(totalPendingAmount)} waiting
            </p>
          )}
        </div>
        <Button size="sm" onClick={handleSetupClick} className="bg-orange-600 hover:bg-orange-700 text-white">
          Setup
        </Button>
      </div>
    );
  }

  // Default card variant
  return (
    <Card className={`border-orange-200 bg-orange-50 dark:bg-orange-950 dark:border-orange-800 ${className}`}>
      <CardContent className="p-6">
        <div className="flex items-start gap-4">
          <div className="p-2 bg-orange-100 dark:bg-orange-900 rounded-lg">
            <CreditCard className="h-6 w-6 text-orange-600" />
          </div>
          
          <div className="flex-1 space-y-3">
            <div>
              <h3 className="font-semibold text-orange-900 dark:text-orange-100">
                Complete Your Payment Setup
              </h3>
              <p className="text-sm text-orange-700 dark:text-orange-300 mt-1">
                You need to complete your Stripe Connect setup to receive payments from completed jobs.
              </p>
            </div>

            {isLoading ? (
              <div className="animate-pulse space-y-2">
                <div className="h-4 bg-orange-200 rounded w-3/4"></div>
                <div className="h-4 bg-orange-200 rounded w-1/2"></div>
              </div>
            ) : hasEarnings ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <DollarSign className="h-4 w-4 text-orange-600" />
                  <span className="font-medium text-orange-900 dark:text-orange-100">
                    {formatCurrency(totalPendingAmount)} pending
                  </span>
                  <Badge variant="secondary" className="bg-orange-100 text-orange-800">
                    {pendingEarnings?.completedJobs?.length || 0} completed jobs
                  </Badge>
                </div>
                
                {pendingEarnings?.acceptedProposals && pendingEarnings.acceptedProposals.length > 0 && (
                  <div className="flex items-center gap-2 text-sm text-orange-700 dark:text-orange-300">
                    <Clock className="h-4 w-4" />
                    <span>
                      {pendingEarnings.acceptedProposals.length} accepted proposals waiting for setup
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-2 text-sm text-orange-700 dark:text-orange-300">
                <CheckCircle className="h-4 w-4" />
                <span>Setup now to start receiving payments immediately</span>
              </div>
            )}

            <div className="flex items-center gap-3 pt-2">
              <Button 
                onClick={handleSetupClick}
                className="bg-orange-600 hover:bg-orange-700 text-white"
              >
                <CreditCard className="h-4 w-4 mr-2" />
                Complete Payment Setup
              </Button>
              
              <Button 
                variant="outline" 
                size="sm"
                onClick={() => setDismissed(true)}
                className="text-orange-700 border-orange-300 hover:bg-orange-100 dark:text-orange-300 dark:border-orange-700 dark:hover:bg-orange-900"
              >
                Remind me later
              </Button>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}