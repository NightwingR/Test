import { useState, useEffect } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { format } from "date-fns";
import { CalendarIcon, UserPlus, ArrowRight, CheckCircle } from "lucide-react";
import { cn } from "@/lib/utils";

import Footer from "@/components/footer";
import { MobileHeader } from "@/components/mobile-header";
import { AustralianSuburbAutocomplete } from "@/components/australian-suburb-autocomplete";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest } from "@/lib/queryClient";
import CalendarBooking from "@/components/calendar-booking";
import { z } from "zod";

import { categoriesWithSubcategories } from "@shared/categories";

// Enhanced job form schema with improved Other category handling
const enhancedJobSchema = z.object({
  title: z.string().min(1, "Job title is required"),
  category: z.string().min(1, "Category is required"),
  subcategory: z.string().min(1, "Subcategory is required").or(z.literal("Other")),
  description: z.string().min(1, "Job description is required"),
  locationType: z.enum(["online", "onsite"], { required_error: "Location type is required" }),
  location: z.string().optional(),
  budget: z.number().min(1, "Budget is required"),
  timelineType: z.enum(["on_date", "before_date", "flexible"], { required_error: "Timeline type is required" }),
  timelineDate: z.date().optional(),
  needSpecificTime: z.boolean().optional(),
  timeOfDay: z.string().optional(),
  availableDates: z.array(z.date()).optional(),
  servicePackage: z.string().optional(),
  requirements: z.string().optional(),
  contactName: z.string().min(1, "Name is required"),
  contactPhone: z.string().min(1, "Phone is required"),
  contactEmail: z.string().email("Valid email is required"),
});

type EnhancedJobForm = z.infer<typeof enhancedJobSchema>;

const timeSlots = [
  { value: "morning", label: "Morning (Before 10am)" },
  { value: "midday", label: "Midday (10am - 2pm)" },
  { value: "afternoon", label: "Afternoon (2pm - 6pm)" },
  { value: "evening", label: "Evening (After 6pm)" },
];

export default function PostJob() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const [selectedDates, setSelectedDates] = useState<Date[]>([]);
  const [selectedServicePackage, setSelectedServicePackage] = useState<string | null>(null);
  const [showSignupDialog, setShowSignupDialog] = useState(false);
  const [hasRestoredData, setHasRestoredData] = useState(false);
  const [jobAlreadySubmitted, setJobAlreadySubmitted] = useState(false);

  // Check authentication status
  const { user: authUser, isLoading: authLoading, isAuthenticated } = useAuth();
  
  const form = useForm<EnhancedJobForm>({
    resolver: zodResolver(enhancedJobSchema),
    defaultValues: {
      title: "",
      category: "",
      subcategory: "",
      description: "",
      locationType: "onsite",
      location: "",
      budget: 0,
      timelineType: "flexible",
      needSpecificTime: false,
      availableDates: [],
      servicePackage: "",
      requirements: "",
      contactName: "",
      contactPhone: "",
      contactEmail: "",
    },
  });

  // Define postJobMutation first before using it in useEffect
  const postJobMutation = useMutation({
    mutationFn: async (data: EnhancedJobForm) => {
      const jobData = {
        title: data.title,
        description: data.description,
        category: data.category,
        subcategory: data.subcategory,
        locationType: data.locationType,
        location: data.locationType === "onsite" ? data.location : null,
        budget: Math.round(data.budget * 100), // Convert to cents
        timelineType: data.timelineType,
        timelineDate: data.timelineDate || null,
        timeOfDay: data.needSpecificTime ? data.timeOfDay : null,
        availableDates: selectedDates,
        servicePackage: selectedServicePackage,
        requirements: data.requirements || null,
        contactName: data.contactName,
        contactPhone: data.contactPhone,
        contactEmail: data.contactEmail,
      };

      // If user is authenticated, post job directly
      if (isAuthenticated) {
        const response = await apiRequest("POST", "/api/jobs", jobData);
        return response.json();
      } else {
        // Store job data for after signup
        localStorage.setItem('pendingJobData', JSON.stringify(jobData));
        localStorage.setItem('pendingJobPost', 'true'); // Flag for signup/login flow
        localStorage.setItem('signupFlow', 'poster');
        localStorage.setItem('userTypeForSignup', 'poster');
        localStorage.setItem('postSignupRedirect', '/post-job');
        return { success: true, requiresSignup: true };
      }
    },
    onSuccess: (data) => {
      setJobAlreadySubmitted(true); // Prevent duplicate submissions
      
      if (data.requiresSignup) {
        toast({
          title: "Job Details Saved!",
          description: "Please create an account to publish your job.",
        });
        setShowSignupDialog(true);
      } else {
        // Clean up all related localStorage keys to prevent auto-resubmission
        [
          'pendingJobData',
          'pendingJobPost',
          'postSignupRedirect',
          'postLoginRedirect',
          'postVerificationRedirect',
          'signupFlow',
          'userTypeForSignup'
        ].forEach(key => localStorage.removeItem(key));
        
        // Get job ID from response for success page
        const jobId = data.id;
        
        toast({
          title: "Job Posted Successfully!",
          description: "Your job has been published and is now visible to taskers.",
        });
        
        // Redirect to new success screen
        if (jobId) {
          navigate(`/job-post-success/${jobId}`);
        } else {
          navigate("/job-post-success");
        }
      }
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message || "Failed to post job. Please try again.",
        variant: "destructive",
      });
    },
  });

  // Combined effect for authentication and job data restoration
  useEffect(() => {
    // Check for pending job data first
    const pendingJobData = localStorage.getItem('pendingJobData');
    const justCompletedSignup = localStorage.getItem('postVerificationRedirect') === '/post-job';
    
    console.log('=== POST-JOB PAGE DEBUG ===');
    console.log('Pending job data in localStorage:', pendingJobData);
    console.log('Just completed signup:', justCompletedSignup);
    console.log('Auth user:', authUser);
    console.log('Is authenticated:', isAuthenticated);
    
    if (pendingJobData) {
      try {
        const jobData = JSON.parse(pendingJobData);
        console.log('Restoring pending job data:', jobData);
        
        // Restore form values
        form.setValue("title", jobData.title || "");
        form.setValue("description", jobData.description || "");
        form.setValue("category", jobData.category || "");
        form.setValue("locationType", jobData.locationType || "onsite");
        form.setValue("location", jobData.location || "");
        // Smart budget restoration - handle both dollar and cent values correctly
        const smartBudgetRestore = (storedBudget: number): number => {
          if (!storedBudget || storedBudget === 0) return 0;
          
          // If the stored value is very large (> 10000), it's likely in cents
          // If it's smaller, it might be in dollars from old storage
          if (storedBudget > 10000) {
            return storedBudget / 100; // Convert cents to dollars for display
          } else {
            return storedBudget; // Assume it's already in dollars
          }
        };
        
        form.setValue("budget", smartBudgetRestore(jobData.budget));
        form.setValue("timelineType", jobData.timelineType || "flexible");
        form.setValue("timelineDate", jobData.timelineDate ? new Date(jobData.timelineDate) : undefined);
        form.setValue("timeOfDay", jobData.timeOfDay || "");
        form.setValue("requirements", jobData.requirements || "");
        form.setValue("contactName", jobData.contactName || "");
        form.setValue("contactPhone", jobData.contactPhone || "");
        form.setValue("contactEmail", jobData.contactEmail || "");
        
        // Restore dates and service package
        if (jobData.availableDates) {
          const restoredDates = jobData.availableDates.map((dateStr: string) => new Date(dateStr));
          setSelectedDates(restoredDates);
        }
        if (jobData.servicePackage) {
          setSelectedServicePackage(jobData.servicePackage);
        }
        
        setHasRestoredData(true);
        
        // Clean up localStorage flags after successful restoration
        // ❌ DISABLED: This was interfering with guest job posting flow
        // localStorage.removeItem('pendingJobPost');
        // localStorage.removeItem('postSignupRedirect');
        // localStorage.removeItem('postVerificationRedirect');
        // localStorage.removeItem('signupFlow');
        // localStorage.removeItem('userTypeForSignup');
        
        toast({
          title: "Welcome back! Job Details Restored",
          description: "Your job information has been restored. Ready to publish!",
        });
      } catch (error) {
        console.error('Error restoring pending job data:', error);
      }
    }

    // Auto-populate contact information when user data is available
    if (authUser) {
      // Only override contact fields if they're empty or if we have pending data
      if (pendingJobData) {
        // Keep the restored contact info from pending data
      } else {
        // Fill with user's info if no pending data
        form.setValue("contactName", `${authUser.firstName || ""} ${authUser.lastName || ""}`.trim());
        form.setValue("contactPhone", authUser.phone || "");
        form.setValue("contactEmail", authUser.email || "");
      }
      
      // Handle auto-submission after successful authentication
      const postLoginRedirect = localStorage.getItem('postLoginRedirect');
      
      // Single guard to prevent duplicate submissions
      if (!jobAlreadySubmitted && pendingJobData && (justCompletedSignup || postLoginRedirect === '/post-job')) {
        // Verify user is authenticated, has valid session
        if (authUser && authUser.id && isAuthenticated) {
          console.log("Auto-submitting job for authenticated user:", authUser.email);
          
          // Set flag BEFORE triggering mutation to prevent race conditions
          setJobAlreadySubmitted(true);
          
          // Clear all localStorage flags immediately
          localStorage.removeItem('pendingJobData');
          localStorage.removeItem('pendingJobPost');
          localStorage.removeItem('postSignupRedirect');
          localStorage.removeItem('postLoginRedirect');
          localStorage.removeItem('postVerificationRedirect');
          localStorage.removeItem('signupFlow');
          localStorage.removeItem('userTypeForSignup');
          
          // Auto-submit the job after a short delay to allow form population
          setTimeout(() => {
            const formData = form.getValues();
            console.log("Auto-submitting job data:", { title: formData.title, email: formData.contactEmail });
            
            postJobMutation.mutate(formData);
            
            toast({
              title: "Publishing Your Job...",
              description: "Your job is being published automatically.",
            });
          }, 1000);
        } else {
          console.warn("Auto-submission skipped - user not authenticated");
          // Clear redirect flags but keep pending data for manual submission
          localStorage.removeItem('postSignupRedirect');
          localStorage.removeItem('postLoginRedirect');
        }
      }
    }
  }, [authUser, form, postJobMutation, toast]);

  const locationType = form.watch("locationType");
  const timelineType = form.watch("timelineType");
  const needSpecificTime = form.watch("needSpecificTime");
  const selectedCategory = form.watch("category");

  // Get subcategories for the selected category
  const availableSubcategories = selectedCategory && selectedCategory !== "" 
    ? Object.keys(categoriesWithSubcategories[selectedCategory as keyof typeof categoriesWithSubcategories] || {})
    : [];

  // Get all specific subcategory items for the selected subcategory
  const getSubcategoryItems = (category: string, subcategory: string) => {
    if (!category || !subcategory) return [];
    const categoryData = categoriesWithSubcategories[category as keyof typeof categoriesWithSubcategories];
    if (!categoryData) return [];
    return categoryData[subcategory as keyof typeof categoryData] || [];
  };

  // Reset subcategory when category changes
  const handleCategoryChange = (value: string) => {
    form.setValue("category", value);
    form.setValue("subcategory", ""); // Reset subcategory when category changes
  };



  const onSubmit = (data: EnhancedJobForm) => {
    if (jobAlreadySubmitted) return; // Prevent multiple submissions
    
    setJobAlreadySubmitted(true); // Set flag before mutation
    postJobMutation.mutate(data);
  };

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Mobile Header - Show only on mobile devices */}
      <div className="block lg:hidden">
        <MobileHeader pageTitle="Post Job" />
      </div>
      
      {/* Mobile spacing for header - MOBILE ONLY */}
      <div className="header-safe"></div>
      
      <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Restored Job Data Banner */}
        {hasRestoredData && isAuthenticated && (
          <div className="mb-6 bg-gradient-to-r from-green-600 to-emerald-600 text-white p-4 rounded-lg shadow-lg">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <CheckCircle className="h-6 w-6 flex-shrink-0" />
                <div>
                  <h3 className="font-semibold text-lg">Job Details Restored!</h3>
                  <p className="text-green-100 text-sm">
                    Your job is ready to publish. Review details below and click "Post Job".
                  </p>
                </div>
              </div>
              <Button
                onClick={() => {
                  if (jobAlreadySubmitted) return; // Prevent multiple submissions
                  
                  setJobAlreadySubmitted(true); // Set flag before mutation
                  
                  // Clean up localStorage immediately
                  localStorage.removeItem('pendingJobData');
                  localStorage.removeItem('pendingJobPost');
                  setHasRestoredData(false);
                  
                  const formData = form.getValues();
                  postJobMutation.mutate(formData);
                }}
                variant="secondary"
                size="sm"
                className="bg-white text-green-700 hover:bg-green-50"
                disabled={postJobMutation.isPending || jobAlreadySubmitted}
              >
                {postJobMutation.isPending ? "Publishing..." : "Publish Now"}
              </Button>
            </div>
          </div>
        )}
        
        <Card>
          <CardHeader className="text-center">
            <CardTitle className="text-3xl font-bold text-gray-900">Post a Job</CardTitle>
            <p className="text-lg text-gray-600">
              Tell us what you need done and we'll connect you with skilled professionals
            </p>
          </CardHeader>
          
          <CardContent>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                {/* Job Title */}
                <FormField
                  control={form.control}
                  name="title"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Job Title</FormLabel>
                      <FormControl>
                        <Input placeholder="e.g. Kitchen Tap Repair" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Category */}
                <FormField
                  control={form.control}
                  name="category"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Category *</FormLabel>
                      <Select onValueChange={handleCategoryChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Select a category" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          {Object.keys(categoriesWithSubcategories).map((category) => (
                            <SelectItem key={category} value={category}>
                              {category}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Subcategory */}
                <FormField
                  control={form.control}
                  name="subcategory"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Subcategory *</FormLabel>
                      <Select 
                        onValueChange={field.onChange} 
                        value={field.value}
                        disabled={!selectedCategory || availableSubcategories.length === 0}
                      >
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder={
                              !selectedCategory 
                                ? "Select a category first" 
                                : availableSubcategories.length === 0 
                                  ? "No subcategories available"
                                  : "Select a subcategory"
                            } />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          {availableSubcategories.map((subcategory) => (
                            <SelectItem key={subcategory} value={subcategory}>
                              {subcategory}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Job Description */}
                <FormField
                  control={form.control}
                  name="description"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Job Description</FormLabel>
                      <FormControl>
                        <Textarea 
                          rows={4}
                          placeholder="Describe your job in detail..."
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Location Type */}
                <FormField
                  control={form.control}
                  name="locationType"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Location</FormLabel>
                      <FormControl>
                        <RadioGroup
                          onValueChange={field.onChange}
                          value={field.value}
                          className="flex flex-row space-x-6"
                        >
                          <div className="flex items-center space-x-2">
                            <RadioGroupItem value="online" id="online" />
                            <Label htmlFor="online">Online</Label>
                          </div>
                          <div className="flex items-center space-x-2">
                            <RadioGroupItem value="onsite" id="onsite" />
                            <Label htmlFor="onsite">Onsite</Label>
                          </div>
                        </RadioGroup>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Address Search (only for onsite) */}
                {locationType === "onsite" && (
                  <FormField
                    control={form.control}
                    name="location"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Address</FormLabel>
                        <FormControl>
                          <AustralianSuburbAutocomplete
                            value={field.value || ""}
                            onSuburbSelect={(suburb) => {
                              field.onChange(suburb ? suburb.formatted : "");
                            }}
                            placeholder="Start typing your suburb..."
                            className="w-full"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}

                {/* Budget */}
                <FormField
                  control={form.control}
                  name="budget"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Budget (AUD)</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-500">$</span>
                          <Input 
                            type="number" 
                            min="0"
                            step="0.01"
                            placeholder="Please enter budget"
                            className="pl-8 [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none [-moz-appearance:textfield]"
                            {...field}
                            onChange={(e) => field.onChange(e.target.value === "" ? 0 : Number(e.target.value))}
                            value={field.value === 0 ? "" : field.value}
                          />
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Timeline Type */}
                <FormField
                  control={form.control}
                  name="timelineType"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>When do you need this done?</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Select timeline" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="on_date">On Time</SelectItem>
                          <SelectItem value="before_date">Before Time</SelectItem>
                          <SelectItem value="flexible">I'm Flexible</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />



                {/* Time preferences for flexible timeline */}
                {timelineType === "flexible" && (
                  <>
                    <FormField
                      control={form.control}
                      name="needSpecificTime"
                      render={({ field }) => (
                        <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                          <FormControl>
                            <Checkbox
                              checked={field.value}
                              onCheckedChange={field.onChange}
                            />
                          </FormControl>
                          <div className="space-y-1 leading-none">
                            <FormLabel>I need a certain time of day</FormLabel>
                          </div>
                        </FormItem>
                      )}
                    />

                    {needSpecificTime && (
                      <FormField
                        control={form.control}
                        name="timeOfDay"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Preferred Time</FormLabel>
                            <Select onValueChange={field.onChange} value={field.value}>
                              <FormControl>
                                <SelectTrigger>
                                  <SelectValue placeholder="Select time preference" />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                <SelectItem value="morning">Before 10am</SelectItem>
                                <SelectItem value="midday">Midday - 10am - 2pm</SelectItem>
                                <SelectItem value="afternoon">Afternoon - 2pm - 6pm</SelectItem>
                                <SelectItem value="evening">Evening - After 6pm</SelectItem>
                              </SelectContent>
                            </Select>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}
                  </>
                )}

                {/* Calendar Booking System */}
                <div className="space-y-4">
                  <FormLabel>Available Dates & Service Options</FormLabel>
                  <CalendarBooking
                    onDateSelect={(date) => {
                      const newDates = [...selectedDates];
                      const existingIndex = newDates.findIndex(d => 
                        d.toDateString() === date.toDateString()
                      );
                      
                      if (existingIndex >= 0) {
                        newDates.splice(existingIndex, 1);
                      } else {
                        newDates.push(date);
                      }
                      
                      setSelectedDates(newDates);
                      form.setValue("availableDates", newDates);
                    }}
                    onPackageSelect={(packageId) => {
                      setSelectedServicePackage(packageId);
                      form.setValue("servicePackage", packageId);
                    }}
                    availableDates={selectedDates}
                    servicePackages={[
                      {
                        id: "basic",
                        name: "Basic Service",
                        price: 50,
                        color: "#3B82F6",
                        icon: "⚡"
                      },
                      {
                        id: "premium",
                        name: "Premium Service", 
                        price: 100,
                        color: "#8B5CF6",
                        icon: "⭐"
                      },
                      {
                        id: "deluxe",
                        name: "Deluxe Service",
                        price: 150,
                        color: "#F59E0B",
                        icon: "👑"
                      }
                    ]}
                  />
                </div>



                {/* Requirements */}
                <FormField
                  control={form.control}
                  name="requirements"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Additional Requirements (Optional)</FormLabel>
                      <FormControl>
                        <Textarea 
                          rows={3}
                          placeholder="Any specific requirements, materials needed, or additional details..."
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Contact Information */}
                <div className="grid md:grid-cols-2 gap-4">
                  <FormField
                    control={form.control}
                    name="contactName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Your Name</FormLabel>
                        <FormControl>
                          <Input placeholder="Enter your name" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="contactPhone"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Phone Number</FormLabel>
                        <FormControl>
                          <Input placeholder="Enter your phone number" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                <FormField
                  control={form.control}
                  name="contactEmail"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email Address</FormLabel>
                      <FormControl>
                        <Input type="email" placeholder="Enter your email" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Submit Button */}
                <div className="pt-6">
                  <Button 
                    type="submit" 
                    className="w-full" 
                    size="lg"
                    disabled={postJobMutation.isPending}
                  >
                    {postJobMutation.isPending ? "Posting Job..." : "Post Job"}
                  </Button>
                  <p className="text-sm text-gray-500 text-center mt-3">
                    By posting a job, you agree to our terms of service and privacy policy.
                  </p>
                </div>
              </form>
            </Form>
          </CardContent>
        </Card>
      </div>

      {/* Signup Dialog for Unregistered Users */}
      <Dialog open={showSignupDialog} onOpenChange={setShowSignupDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-xl">
              <UserPlus className="h-6 w-6 text-primary" />
              Ready to Publish Your Job?
            </DialogTitle>
            <DialogDescription className="text-base">
              Your job details have been saved! Create your account to publish your job and start receiving offers from skilled professionals.
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4 mt-6">
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
              <h4 className="font-semibold text-blue-900 mb-2">What happens next:</h4>
              <ul className="text-sm text-blue-800 space-y-1">
                <li>• Your job will be published immediately after signup</li>
                <li>• You'll start receiving offers within minutes</li>
                <li>• Your contact details will be pre-filled from this form</li>
              </ul>
            </div>

            <div className="flex flex-col sm:flex-row gap-3">
              <Button
                onClick={() => {
                  setShowSignupDialog(false);
                  navigate("/auth/comprehensive-signup");
                }}
                className="flex-1 bg-primary hover:bg-primary/90"
              >
                <UserPlus className="h-4 w-4 mr-2" />
                Get Started
                <ArrowRight className="h-4 w-4 ml-2" />
              </Button>
              
              <Button
                variant="outline"
                onClick={() => {
                  setShowSignupDialog(false);
                  navigate("/signin");
                }}
                className="flex-1"
              >
                Sign In Instead
              </Button>
            </div>

            <p className="text-xs text-gray-500 text-center">
              Already have an account? Use "Sign In Instead" to continue with your existing account.
            </p>
          </div>
        </DialogContent>
      </Dialog>

      <Footer />
    </div>
  );
}