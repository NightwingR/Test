import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Mail, CheckCircle, Clock, ArrowRight } from "lucide-react";
import { sendEmailVerification } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { useToast } from "@/hooks/use-toast";

interface EmailVerificationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onVerify: () => void;
  onSkip: () => void;
  userEmail: string;
  isGuestPosting?: boolean;
}

export function EmailVerificationModal({ 
  isOpen, 
  onClose, 
  onVerify, 
  onSkip, 
  userEmail,
  isGuestPosting = false 
}: EmailVerificationModalProps) {
  const [emailSent, setEmailSent] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const { toast } = useToast();

  const handleSendVerification = async () => {
    if (!auth.currentUser) {
      toast({
        title: "Error",
        description: "No authenticated user found. Please try signing up again.",
        variant: "destructive",
      });
      return;
    }

    setIsLoading(true);
    try {
      // Configure action code settings for PWA redirect
      const actionCodeSettings = {
        url: `${window.location.origin}/verify-email-success`,
        handleCodeInApp: true,
      };

      await sendEmailVerification(auth.currentUser, actionCodeSettings);
      setEmailSent(true);
      
      toast({
        title: "Verification Email Sent!",
        description: "Check your inbox and click the verification link.",
      });
      
      // Auto-proceed after showing success for 2 seconds
      setTimeout(() => {
        onVerify();
      }, 2000);
      
    } catch (error: any) {
      console.error('Email verification failed:', error);
      toast({
        title: "Failed to Send Email",
        description: "Please try again or continue without verification.",
        variant: "destructive",
      });
      // Do not call onVerify() on email send failure - user must manually choose to skip or retry
    } finally {
      setIsLoading(false);
    }
  };

  const handleSkip = () => {
    toast({
      title: isGuestPosting ? "Account Created!" : "Welcome!",
      description: "You can verify your email later from your profile settings.",
    });
    onSkip();
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="text-center">
          <div className="mx-auto mb-4 h-12 w-12 rounded-full bg-blue-100 flex items-center justify-center">
            {emailSent ? (
              <CheckCircle className="h-6 w-6 text-green-600" />
            ) : (
              <Mail className="h-6 w-6 text-blue-600" />
            )}
          </div>
          <DialogTitle>
            {emailSent ? "Email Sent!" : "Verify Your Email"}
          </DialogTitle>
          <DialogDescription>
            {emailSent 
              ? `We've sent a verification link to ${userEmail}. Click the link in your email to verify your account.`
              : `We'll send a verification link to ${userEmail} to secure your account.`
            }
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!emailSent ? (
            <>
              <Card className="bg-blue-50 border-blue-200">
                <CardContent className="pt-4">
                  <div className="flex items-center space-x-3">
                    <CheckCircle className="h-5 w-5 text-blue-600 flex-shrink-0" />
                    <div className="text-sm">
                      <p className="font-medium text-blue-900">Recommended: Verify Now</p>
                      <p className="text-blue-700">Secure your account and unlock all features</p>
                    </div>
                  </div>
                </CardContent>
              </Card>

              <div className="grid grid-cols-1 gap-3">
                <Button 
                  onClick={handleSendVerification}
                  disabled={isLoading}
                  className="w-full"
                  data-testid="button-send-verification"
                >
                  {isLoading ? (
                    <>
                      <Clock className="mr-2 h-4 w-4 animate-spin" />
                      Sending Email...
                    </>
                  ) : (
                    <>
                      <Mail className="mr-2 h-4 w-4" />
                      Send Verification Email
                    </>
                  )}
                </Button>

                <Button 
                  variant="outline" 
                  onClick={handleSkip}
                  className="w-full"
                  data-testid="button-skip-verification"
                >
                  {isGuestPosting ? "Skip & Continue to Job Posting" : "Skip for Now"}
                  <ArrowRight className="ml-2 h-4 w-4" />
                </Button>
              </div>
            </>
          ) : (
            <>
              <Card className="bg-green-50 border-green-200">
                <CardContent className="pt-4">
                  <div className="text-center">
                    <CheckCircle className="h-8 w-8 text-green-600 mx-auto mb-2" />
                    <p className="font-medium text-green-900">Email sent successfully!</p>
                    <p className="text-sm text-green-700 mt-1">
                      Check your inbox and click the verification link. 
                      You can continue using the app in the meantime.
                    </p>
                  </div>
                </CardContent>
              </Card>

              <Button onClick={onVerify} className="w-full" data-testid="button-continue">
                {isGuestPosting ? "Continue to Job Posting" : "Continue to Dashboard"}
              </Button>
            </>
          )}

          <p className="text-xs text-gray-500 text-center">
            You can always verify your email later from your profile settings.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}