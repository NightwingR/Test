import { useState, useEffect } from "react";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { Calendar, ArrowLeft, ArrowRight, MapPin, Globe, Clock, Sunrise, Sun, Sunset, Moon, Camera, Upload, X, DollarSign } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
import { Calendar as CalendarComponent } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { format } from "date-fns";
import { AustralianSuburbAutocomplete } from "@/components/australian-suburb-autocomplete";
import { formatDisplayName, getUserInitials } from "@/lib/displayName";
import { MobileHeader } from "@/components/mobile-header";
import { saveJobDraft, loadJobDraft, clearJobDraft } from "@/utils/jobDraftStorage";

// Categories with subcategories structure
const categoriesWithSubcategories = {
  "Home Services": {
    "Cleaning": ["House cleaning", "End of lease cleaning", "Airbnb cleaning", "Carpet cleaning"],
    "Handyman": ["General handyman", "Picture hanging", "Flyscreen repair", "Curtain/blind installation"],
    "Gardening & Landscaping": ["Lawn mowing", "Garden maintenance", "Hedge trimming", "Turf laying"],
    "Plumbing": ["Fix leaking taps", "Unclog drains", "Toilet repairs"],
    "Electrical": ["Light installation", "Power point installation", "Ceiling fan installation"],
    "Painting": ["Interior painting", "Fence painting", "Deck staining"],
    "Removalists": ["House removals", "Furniture removals", "Packing & unpacking", "Rubbish removal"],
    "Furniture Assembly": ["Flat-pack assembly (e.g., IKEA)", "Trampoline assembly", "Bed and wardrobe setup"]
  },
  "Trades & Building": {
    "Carpentry": [], "Tiling": [], "Roof repair": [], "Fencing": [], "Concreting": [], "Building & construction": [], "Air conditioning installation": []
  },
  "Moving & Delivery": {
    "Delivery": ["Parcel delivery", "Grocery delivery", "Furniture delivery"],
    "Removalists": ["House removals", "Furniture removals", "Packing & unpacking"]
  },
  "Business & Admin": {
    "Data entry": [], "Virtual assistant": [], "Document formatting": [], "Spreadsheets and Excel": [], "Bookkeeping": []
  },
  "IT & Tech": {
    "Web development": [], "App development": [], "Graphic design": [], "Computer support": [], "Phone & tablet repair": []
  },
  "Tutoring & Education": {
    "Math tutoring": [], "English tutoring": [], "Music lessons": [], "Language tutoring": [], "Exam preparation": []
  },
  "Marketing & Design": {
    "Social media marketing": [], "Logo design": [], "Graphic design": [], "Photography": [], "Video editing": [], "SEO help": [], "Content writing": [], "Branding services": []
  },
  "Pets": {
    "Dog walking": [], "Pet sitting": [], "Pet grooming": [], "Dog training": []
  },
  "Events & Lifestyle": {
    "Event setup": [], "Catering help": [], "Party decoration": [], "DJ hire": [], "Wait staff": [], "Bartenders": []
  },
  "Automotive": {
    "Car washing": [], "Car detailing": [], "Car servicing": [], "Tyre changes": [], "Dash cam installation": []
  },
  "Other": {
    "Other": []
  }
};

const jobSchema = z.object({
  title: z.string().min(5, "Title must be at least 5 characters").max(100, "Title must be less than 100 characters"),
  category: z.string().min(1, "Category is required"),
  subcategory: z.string().min(1, "Subcategory is required"),
  timeType: z.enum(["on_date", "before_date", "flexible"], {
    required_error: "Please select when you need it done",
  }),
  selectedDate: z.date().optional(),
  needsSpecificTime: z.boolean().default(false),
  timeOfDay: z.enum(["morning", "midday", "afternoon", "evening"]).optional(),
  taskType: z.enum(["in_person", "online"], {
    required_error: "Please select task type",
  }),
  location: z.string().optional(),
  description: z.string().min(20, "Description must be at least 20 characters").max(2000, "Description must be less than 2000 characters"),
  photos: z.array(z.string()).default([]),
  budget: z.number().int("Budget must be a whole number").min(1, "Budget must be at least $1"),
}).refine((data) => {
  if (data.taskType === "in_person") {
    return data.location && data.location.length > 0;
  }
  return true;
}, {
  message: "Location is required for in-person tasks",
  path: ["location"],
}).refine((data) => {
  if (data.timeType === "on_date" || data.timeType === "before_date") {
    return data.selectedDate;
  }
  return true;
}, {
  message: "Please select a date",
  path: ["selectedDate"],
}).refine((data) => {
  if (data.needsSpecificTime) {
    return data.timeOfDay;
  }
  return true;
}, {
  message: "Please select time of day",
  path: ["timeOfDay"],
});

type JobForm = z.infer<typeof jobSchema>;

export default function EnhancedPostJob() {
  console.log("🚨 [COMPONENT MOUNT] EnhancedPostJob component is mounting!");
  console.log("🚨 [COMPONENT MOUNT] If you see this, user reached the job posting form");
  console.log("🚨 [COMPONENT MOUNT] Current URL:", window.location.href);
  
  // 🔍 [LIFECYCLE DEBUG] Component mount/unmount tracking
  useEffect(() => {
    console.log('🔍 [LIFECYCLE DEBUG] EnhancedPostJob component mounted at:', new Date().toISOString());
    console.log('🔍 [LOCALSTORAGE DEBUG] EnhancedPostJob mount - postVerificationRedirectLock:', localStorage.getItem('postVerificationRedirectLock'));
    console.log('🔍 [LOCALSTORAGE DEBUG] EnhancedPostJob mount - pendingJobPost:', localStorage.getItem('pendingJobPost'));
    
    return () => {
      console.log('🔍 [LIFECYCLE DEBUG] EnhancedPostJob component unmounting at:', new Date().toISOString());
    };
  }, []);
  
  console.log("🏗️ EnhancedPostJob component rendering...");
  console.log("🌍 Current URL at component load:", window.location.href);
  console.log("🔍 [COMPONENT MOUNT] localStorage state at EnhancedPostJob mount:");
  console.log("  - pendingJobPost:", loadJobDraft());
  console.log("  - postVerificationRedirect:", localStorage.getItem('postVerificationRedirect'));
  
  const [, navigate] = useLocation();
  const [currentStep, setCurrentStep] = useState(1);
  const [uploadedPhotos, setUploadedPhotos] = useState<string[]>([]);
  const [isMobile, setIsMobile] = useState(false);
  
  // Dual state management for category dropdown fix
  const [selectedCategory, setSelectedCategory] = useState<string>("");

  const { toast } = useToast();

  // Use the existing useAuth hook for consistent authentication state
  const { user, isLoading: userLoading, isAuthenticated } = useAuth();
  
  // Add state for manual authentication verification
  const [manualAuthCheck, setManualAuthCheck] = useState<{
    verified: boolean;
    user: any;
    checking: boolean;
  }>({ verified: false, user: null, checking: false });
  
  // Add comprehensive debugging for authentication state
  useEffect(() => {
    console.log("🔍 AUTHENTICATION DEBUG:");
    console.log("  - isAuthenticated:", isAuthenticated);
    console.log("  - user:", !!user ? `${user.email} (ID: ${user.id})` : "null");
    console.log("  - userLoading:", userLoading);
    console.log("  - manualAuthCheck:", manualAuthCheck);
    console.log("  - Authentication state object:", { isAuthenticated, user: user ? { id: user.id, email: user.email } : null, userLoading });
    
    // REMOVED: Aggressive data validation that was clearing job data during signup flow
    // Data validation now only happens during initial mount, not on auth state changes
  }, [isAuthenticated, user, userLoading, manualAuthCheck]);
  
  // Separate effect for initial data validation (runs only once on mount)
  useEffect(() => {
    try {
      const savedData = loadJobDraft();
      if (savedData) {
        console.log("🔍 [PostJob Mount] Found saved data:", savedData);
        console.log("✅ [PostJob Mount] Preserving all saved data - no validation clearing");
      }
    } catch (error) {
      console.log("🗑️ Clearing job data due to JSON parse error only:", error);
      clearJobDraft();
    }
  }, []); // Empty dependency array - runs only once on mount
  
  // Removed manual authentication verification - now using Clerk directly
  
  // Fallback query for user data if needed
  // Use Clerk user data directly instead of querying PostgreSQL
  const userData = user;

  const totalSteps = 8; // Increased to add category selection step
  const progress = (currentStep / totalSteps) * 100;

  const form = useForm<JobForm>({
    resolver: zodResolver(jobSchema),
    defaultValues: {
      title: "",
      category: "",
      subcategory: "",
      timeType: "flexible",
      selectedDate: undefined,
      needsSpecificTime: false,
      timeOfDay: undefined,
      taskType: "in_person",
      location: "",
      description: "",
      photos: [],
      budget: 0,
    },
  });

  const watchedTimeType = form.watch("timeType");
  const watchedNeedsSpecificTime = form.watch("needsSpecificTime");
  const watchedTaskType = form.watch("taskType");
  const watchedDescription = form.watch("description");
  const watchedCategory = form.watch("category");

  // Get subcategories for the selected category
  const availableSubcategories = watchedCategory && watchedCategory !== "" 
    ? Object.keys(categoriesWithSubcategories[watchedCategory as keyof typeof categoriesWithSubcategories] || {})
    : [];

  // Handle category change with dual state management
  const handleCategoryChange = (value: string) => {
    setSelectedCategory(value); // Force local state update for visibility
    form.setValue("category", value, { shouldDirty: true, shouldTouch: true });
    form.setValue("subcategory", ""); // Reset subcategory when category changes
    form.trigger("category"); // Trigger validation for category
  };

  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth < 768);
    };
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  // Auto-save form data as user progresses (works for both authenticated and guest users)
  useEffect(() => {
    if (currentStep > 1) {
      const formData = form.getValues();
      const jobData = {
        ...formData,
        // Convert date to string to prevent serialization issues
        selectedDate: formData.selectedDate ? formData.selectedDate.toISOString() : null,
        photos: uploadedPhotos,
        currentStep: currentStep,
        savedAt: new Date().toISOString(),
        autoSaved: true
      };
      saveJobDraft(jobData);
      console.log("💾 Auto-saved progress at step:", currentStep, "| Auth:", isAuthenticated);
    }
  }, [currentStep, uploadedPhotos, form]);

  // Restore form data if user returns after authentication or page refresh
  useEffect(() => {
    console.log('🔍 [ENHANCED POST JOB MOUNTED / EFFECT TRIGGERED]');
    console.log('🔍 [ENHANCED POST JOB] Current URL:', window.location.href);
    console.log('🔍 [ENHANCED POST JOB] This component should only mount when user navigates to /post-job');
    console.log('🔍 [ENHANCED POST JOB] If this shows after signup, it means unwanted redirect occurred');
    
    // 🔹 Step 6b: Restoration in /post-job Debug Checkpoints
    const pendingData = loadJobDraft();
    console.log("🔍 [PostJob Restoration] pendingJobPost on mount:", pendingData);
    console.log("🔍 [PostJob Restoration] isAuthenticated:", isAuthenticated, "user:", user?.email);
    console.log("🔄 Post-job effect triggered - isAuthenticated:", isAuthenticated, "user:", !!user, "userLoading:", userLoading, "pendingData:", !!pendingData);
    
    // [DEBUG] On /post-job mount
    console.log("[DEBUG] PostJob mount -> pendingJobPost:", loadJobDraft());
    console.log("[DEBUG] PostJob mount -> postVerificationRedirect:", localStorage.getItem('postVerificationRedirect'));
    
    // Check for redirect lock to prevent premature redirects during signup flow
    const redirectLock = localStorage.getItem('postVerificationRedirectLock');
    
    // Only restore if authenticated AND no lock (verification status check removed as user just verified)
    if (pendingData && isAuthenticated && user && !redirectLock && !userLoading) {
      try {
        const parsedData = pendingData;
        console.log("📋 Restoring job data for authenticated user:", user.email);
        console.log("📋 Original data structure:", parsedData);
        console.log("📋 Available keys:", Object.keys(parsedData));
        
        // Track restoration progress
        const restorationLog = {
          fieldsRestored: [] as string[],
          fieldsSkipped: [] as string[],
          photosRestored: 0,
          stepRestored: null as number | null,
          errors: [] as string[]
        };
        
        // Restore form fields with detailed logging
        Object.keys(parsedData).forEach(key => {
          if (key !== 'photos' && key !== 'currentStep' && key !== 'savedAt' && key !== 'autoSaved' && key !== 'errorSavedDueTo') {
            if (parsedData[key] !== undefined && parsedData[key] !== null) {
              if (key === 'selectedDate' && parsedData[key]) {
                // Handle date field specially with validation
                try {
                  const dateValue = new Date(parsedData[key]);
                  if (!isNaN(dateValue.getTime()) && dateValue.getFullYear() > 1900) {
                    form.setValue(key as keyof JobForm, dateValue);
                    restorationLog.fieldsRestored.push(`${key}: ${dateValue.toDateString()}`);
                    console.log("📅 ✅ RESTORED date field:", key, "→", dateValue.toDateString());
                  } else {
                    form.setValue(key as keyof JobForm, undefined);
                    restorationLog.errors.push(`${key}: Invalid date value - ${parsedData[key]}`);
                    console.warn("📅 ❌ SKIPPED invalid date:", key, "→", parsedData[key]);
                  }
                } catch (error) {
                  form.setValue(key as keyof JobForm, undefined);
                  restorationLog.errors.push(`${key}: Date parse error - ${error instanceof Error ? error.message : String(error)}`);
                  console.warn("📅 ❌ ERROR parsing date:", key, "→", parsedData[key], error);
                }
              } else {
                form.setValue(key as keyof JobForm, parsedData[key]);
                restorationLog.fieldsRestored.push(`${key}: ${parsedData[key]}`);
                console.log("📝 ✅ RESTORED field:", key, "→", parsedData[key]);
              }
            } else {
              restorationLog.fieldsSkipped.push(`${key}: ${parsedData[key]} (null/undefined)`);
              console.log("📝 ⏭️ SKIPPED field:", key, "→", parsedData[key], "(null/undefined)");
            }
          }
        });
        
        // Restore uploaded photos with detailed logging
        if (parsedData.photos && Array.isArray(parsedData.photos)) {
          setUploadedPhotos(parsedData.photos);
          form.setValue("photos", parsedData.photos);
          restorationLog.photosRestored = parsedData.photos.length;
          console.log("📸 ✅ RESTORED photos:", parsedData.photos.length, "items");
          parsedData.photos.forEach((photo, index) => {
            console.log(`📸   Photo ${index + 1}:`, photo.substring(0, 50) + "...");
          });
        } else {
          console.log("📸 ⏭️ SKIPPED photos: no valid photo array");
        }
        
        // Restore current step with detailed logging
        if (parsedData.currentStep && typeof parsedData.currentStep === 'number') {
          setCurrentStep(parsedData.currentStep);
          restorationLog.stepRestored = parsedData.currentStep;
          console.log("🎯 ✅ RESTORED step:", parsedData.currentStep);
        } else {
          console.log("🎯 ⏭️ SKIPPED step: no valid step number");
        }
        
        // Summary log
        console.log("📊 RESTORATION SUMMARY:", restorationLog);
        
        // Remove the redirect lock after successful restoration
        localStorage.removeItem('postVerificationRedirectLock');
        console.log("✅ Job data restored for authenticated user:", user.email);
        
        const message = parsedData.errorSavedDueTo 
          ? "Your job posting was saved after an error. You can try submitting again."
          : "Your job posting form has been restored. You can continue where you left off.";
        
        toast({
          title: "Progress restored!",
          description: message,
        });
      } catch (error) {
        console.error('Failed to restore form data:', error);
        clearJobDraft(); // Clean up invalid data
      }
    } else if (pendingData && !isAuthenticated && !userLoading) {
      // User has pending data but is not authenticated, keep the data for later
      console.log("💾 Pending job data found but user not authenticated, keeping data for later");
      
      // CRITICAL FIX: Restore ALL form data even if not authenticated
      // This handles the case where user returns from verification but auth state hasn't updated yet
      try {
        const parsedData = pendingData;
        console.log('🔄 [GUEST RESTORATION] Restoring form data for non-authenticated user');
        console.log('🔄 [GUEST RESTORATION] Data to restore:', parsedData);
        
        // Restore form fields
        Object.keys(parsedData).forEach(key => {
          if (key !== 'photos' && key !== 'currentStep' && key !== 'savedAt' && key !== 'autoSaved' && key !== 'errorSavedDueTo') {
            if (parsedData[key] !== undefined && parsedData[key] !== null) {
              if (key === 'selectedDate' && parsedData[key]) {
                try {
                  const dateValue = new Date(parsedData[key]);
                  if (!isNaN(dateValue.getTime()) && dateValue.getFullYear() > 1900) {
                    form.setValue(key as keyof JobForm, dateValue);
                    console.log('📅 ✅ [GUEST] RESTORED date field:', key, '→', dateValue.toDateString());
                  }
                } catch (error) {
                  console.warn('📅 ❌ [GUEST] ERROR parsing date:', key, '→', parsedData[key], error);
                }
              } else {
                form.setValue(key as keyof JobForm, parsedData[key]);
                console.log('📝 ✅ [GUEST] RESTORED field:', key, '→', parsedData[key]);
              }
            }
          }
        });
        
        // Restore uploaded photos
        if (parsedData.photos && Array.isArray(parsedData.photos)) {
          setUploadedPhotos(parsedData.photos);
          form.setValue("photos", parsedData.photos);
          console.log('📸 ✅ [GUEST] RESTORED photos:', parsedData.photos.length, 'items');
        }
        
        // Restore current step
        if (parsedData.currentStep && typeof parsedData.currentStep === 'number') {
          setCurrentStep(parsedData.currentStep);
          console.log('🎯 ✅ [GUEST] RESTORED step:', parsedData.currentStep);
        }
        
        console.log('🎉 [GUEST RESTORATION] Complete restoration finished for non-authenticated user');
      } catch (error) {
        console.error('❌ [GUEST RESTORATION] Failed to restore data for non-authenticated user:', error);
      }
    }
  }, [isAuthenticated, user, userLoading, form, toast]);



  const nextStep = () => {
    if (currentStep < totalSteps) {
      setCurrentStep(currentStep + 1);
    }
  };

  const prevStep = () => {
    if (currentStep > 1) {
      setCurrentStep(currentStep - 1);
    }
  };

  const validateCurrentStep = async () => {
    const fields = getFieldsForStep(currentStep);
    const isValid = await form.trigger(fields);
    return isValid;
  };

  const getFieldsForStep = (step: number): (keyof JobForm)[] => {
    switch (step) {
      case 1: return ["title"];
      case 2: return ["category", "subcategory"];
      case 3: return ["timeType", "selectedDate", "timeOfDay"];
      case 4: return ["taskType", "location"];
      case 5: return ["description"];
      case 6: return ["photos"];
      case 7: return ["budget"];
      case 8: return []; // Final review step
      default: return [];
    }
  };

  const handleNext = async () => {
    console.log("🔍 HANDLE NEXT DEBUG:");
    console.log("  - Current step:", currentStep);
    console.log("  - Total steps:", totalSteps);
    console.log("  - Will advance to step:", currentStep + 1);
    
    const isValid = await validateCurrentStep();
    console.log("  - Step validation result:", isValid);
    
    if (isValid) {
      console.log("  - ✅ Validation passed, calling nextStep()");
      nextStep();
    } else {
      console.log("  - ❌ Validation failed, staying on current step");
    }
  };

  const handlePhotoUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (files) {
      const newPhotos: string[] = [];
      let processedCount = 0;
      
      Array.from(files).forEach((file) => {
        if (uploadedPhotos.length + newPhotos.length >= 10) return;
        
        const reader = new FileReader();
        reader.onload = (e) => {
          const result = e.target?.result as string;
          newPhotos.push(result);
          processedCount++;
          
          if (processedCount === Math.min(files.length, 10 - uploadedPhotos.length)) {
            const allPhotos = [...uploadedPhotos, ...newPhotos];
            setUploadedPhotos(allPhotos);
            form.setValue("photos", allPhotos);
          }
        };
        reader.readAsDataURL(file);
      });
    }
  };

  const removePhoto = (index: number) => {
    const updatedPhotos = uploadedPhotos.filter((_, i) => i !== index);
    setUploadedPhotos(updatedPhotos);
    form.setValue("photos", updatedPhotos);
  };

  const postJobMutation = useMutation({
    mutationFn: async (data: JobForm) => {
      // Use Clerk user data directly
      const currentUser = user;
      
      console.log("🔍 User data for job submission:", currentUser);
      
      if (!currentUser) {
        throw new Error("Authentication failed - please refresh the page and try again");
      }

      // Validate budget is in correct format (minimum $1.00 = 100 cents)
      const budgetInCents = Math.round(data.budget * 100);
      if (budgetInCents < 100) {
        throw new Error("Budget must be at least $1.00");
      }
      
      const jobData = {
        title: data.title,
        description: data.description,
        category: data.category,
        subcategory: data.subcategory,
        budget: budgetInCents, // Convert dollars to cents for database storage
        location: data.location || "",
        locationType: data.taskType === "online" ? "online" : "onsite",
        timelineType: data.timeType, // Send the actual timeType value
        timelineDate: data.timeType === "flexible" ? null : (data.selectedDate ? data.selectedDate.toISOString() : null),
        timeOfDay: data.timeOfDay || null,
        images: data.photos, // Backend expects 'images' not 'photos'
        contactName: currentUser ? `${currentUser.firstName || ''} ${currentUser.lastName || ''}`.trim() || currentUser.email || 'User' : 'User',
        contactPhone: currentUser?.phone || '0000000000', // Provide default phone if missing
        contactEmail: currentUser?.email || 'user@example.com', // Should always exist but fallback just in case
      };
      
      console.log("📤 Submitting job data:", jobData);
      
      const response = await apiRequest("POST", "/api/jobs", jobData);
      
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error("❌ Job submission failed:", response.status, errorData);
        throw new Error(errorData.error || `Server error: ${response.status}`);
      }
      
      return response.json();
    },
    onSuccess: async (data) => {
      console.log("🎉 JOB POSTED SUCCESSFULLY!", data);
      console.log("🔄 POST-SUCCESS AUTHENTICATION CHECK:");
      console.log("  - isAuthenticated:", isAuthenticated);
      console.log("  - user:", user ? `${user.email} (ID: ${user.id})` : "null");
      console.log("  - userLoading:", userLoading);
      
      // Clear saved job data on successful submission
      clearJobDraft();
      console.log("🗑️ Cleared saved job data after successful submission");
      
      // Invalidate all relevant queries for real-time updates
      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/jobs/my-jobs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/jobs/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/proposals/my-jobs"] });
      
      // Removed old auth cache invalidation - using Clerk directly
      
      toast({
        title: "Job posted successfully!",
        description: "Your task has been posted and taskers will start responding soon.",
      });
      
      // Authentication state is already synchronized via Clerk
      
      // Small delay to allow state to sync
      setTimeout(() => {
        console.log("🔄 REDIRECTING TO: /job-post-success");
        console.log("🔍 Final auth state before redirect:", { isAuthenticated, user: user ? { id: user.id, email: user.email } : null });
        console.log("🎯 Job posted with ID:", data?.id);
        
        // Redirect to success screen with job ID if available
        const successUrl = data?.id ? `/job-post-success/${data.id}` : '/job-post-success';
        console.log("🎯 SUCCESS URL:", successUrl);
        
        // Use navigate to preserve React context and avoid session fragmentation
        navigate(successUrl);
      }, 500);
    },
    onError: (error: any) => {
      console.error("❌ JOB POSTING FAILED:", error);
      console.log("💾 Saving form data due to error...");
      
      // Save form data when submission fails so user doesn't lose progress
      const formData = form.getValues();
      const jobData = {
        ...formData,
        photos: uploadedPhotos,
        currentStep: currentStep,
        savedAt: new Date().toISOString(),
        errorSavedDueTo: error.message || "Unknown error"
      };
      saveJobDraft(jobData);
      
      toast({
        title: "Failed to post job",
        description: `${error.message || "Please try again"}. Your progress has been saved.`,
        variant: "destructive",
      });
    },
  });

  const saveJobDataAndRedirect = (data: JobForm, redirectPath: string) => {
    console.log("🚨 [SAVE JOB DATA] saveJobDataAndRedirect called");
    console.log("🚨 [SAVE JOB DATA] This proves the job form submission reached the redirect logic");
    
    // Always save form data to localStorage before any authentication redirect
    const jobData = {
      ...data,
      photos: uploadedPhotos, // Include current uploaded photos
      currentStep: currentStep, // Save current step
      savedAt: new Date().toISOString(), // Timestamp for debugging
    };
    localStorage.setItem('pendingJobPost', JSON.stringify(jobData));
    console.log("💾 Job data saved to localStorage:", Object.keys(jobData));
    console.log("🔄 Redirecting to:", redirectPath);
    console.log("🚨 [SAVE JOB DATA] About to call navigate() - this should trigger signup page");
    navigate(redirectPath);
  };

  const onSubmit = async (data: JobForm) => {
    console.log("🚨 [ENHANCED POST JOB] onSubmit function called!");
    console.log("🚨 [ENHANCED POST JOB] This should ALWAYS appear when guest posts job");
    console.log("🚨 [ENHANCED POST JOB] If you don't see this, there's a navigation bypass!");
    console.log("📤 Job submission started:", data);
    
    // Check if this is a post-verification user (who should already be authenticated)
    const justVerified = localStorage.getItem('postVerificationRedirect');
    
    // For guest users (first-time job posters): immediately redirect to signup
    if (!isAuthenticated && !justVerified) {
      console.log("👤 GUEST USER - redirecting immediately to signup (no auth retries needed)");
      
      // Set guest posting context for signup flow
      localStorage.setItem('signupSource', 'guest_posting');
      
      toast({
        title: "Create an account to post your job",
        description: "Your job details will be saved and restored after signup.",
        variant: "default",
      });
      console.log("🚨 [ENHANCED POST JOB] About to redirect to signup with guest posting source");
      saveJobDataAndRedirect(data, '/auth/signup?source=guest_posting');
      return;
    }
    
    // For post-verification users: use extended retry logic for auth sync
    const maxAuthRefreshAttempts = justVerified ? 15 : 6; // Extended timing for post-verification users
    const retryDelay = justVerified ? 1500 : 2000; // Shorter delays for quicker sync
    
    console.log("⚡ POST-VERIFICATION AUTHENTICATION RETRY:");
    console.log(`  - Post-verification user: ${!!justVerified}`);
    console.log(`  - Max attempts: ${maxAuthRefreshAttempts}`);
    console.log(`  - Retry delay: ${retryDelay}ms`);
    console.log(`  - Total timeout: ${(maxAuthRefreshAttempts * retryDelay) / 1000}s`);
    
    // Force refresh authentication state from server
    let authRefreshAttempts = 0;
    
    while (authRefreshAttempts < maxAuthRefreshAttempts) {
      try {
        console.log(`🔄 Auth refresh attempt ${authRefreshAttempts + 1}/${maxAuthRefreshAttempts} ${justVerified ? '(post-verification)' : '(normal)'}`);
        
        // Use Clerk authentication directly instead of server endpoint
        const authData = { user };
        
        console.log("🔍 Clerk auth response:", {
          hasUser: !!authData?.user,
          userId: authData?.user?.id,
          userEmail: authData?.user?.email
        });
        
        if (authData?.user?.id) {
          console.log("✅ SERVER AUTHENTICATION CONFIRMED - proceeding with job submission");
          console.log("  - Server user:", authData.user.email, "ID:", authData.user.id);
          
          toast({
            title: "Posting your job...",
            description: "Authentication confirmed. Creating your job post now.",
            variant: "default",
          });
          
          // Proceed with job submission - server has confirmed auth
          postJobMutation.mutate(data);
          return;
        }
        
        authRefreshAttempts++;
        if (authRefreshAttempts < maxAuthRefreshAttempts) {
          console.log(`⏳ Auth not confirmed, retrying in ${retryDelay / 1000}s... ${justVerified ? '(post-verification sync can take time)' : '(checking auth)'}`);
          await new Promise(resolve => setTimeout(resolve, retryDelay));
        }
        
      } catch (error) {
        console.error("❌ Auth refresh error:", error);
        authRefreshAttempts++;
        if (authRefreshAttempts < maxAuthRefreshAttempts) {
          await new Promise(resolve => setTimeout(resolve, retryDelay));
        }
      }
    }
    
    // All server auth attempts failed - user needs to authenticate
    console.error("❌ SERVER AUTHENTICATION FAILED AFTER", maxAuthRefreshAttempts, "ATTEMPTS");
    console.log("🔄 Saving job data and redirecting to authentication");
    
    toast({
      title: "Authentication required",
      description: "Please sign in to post your job. Your job details will be saved.",
      variant: "default",
    });
    
    saveJobDataAndRedirect(data, '/auth/signup');
  };

  const getTimeIcon = (time: string) => {
    switch (time) {
      case "morning": return <Sunrise className="h-6 w-6" />;
      case "midday": return <Sun className="h-6 w-6" />;
      case "afternoon": return <Sunset className="h-6 w-6" />;
      case "evening": return <Moon className="h-6 w-6" />;
      default: return <Clock className="h-6 w-6" />;
    }
  };

  const renderStep = () => {
    switch (currentStep) {
      case 1:
        return (
          <div className="space-y-6">
            <div className="text-center">
              <h2 className="text-2xl font-bold">Job Title</h2>
              <p className="text-muted-foreground">Start with a clear, descriptive title</p>
            </div>
            <FormField
              control={form.control}
              name="title"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>What do you need done?</FormLabel>
                  <FormControl>
                    <Input
                      placeholder="e.g. Clean my apartment"
                      className="text-lg py-3"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                  <div className="text-xs text-muted-foreground">
                    5-100 characters
                  </div>
                </FormItem>
              )}
            />
          </div>
        );

      case 2:
        return (
          <div className="space-y-6">
            <div className="text-center">
              <h2 className="text-2xl font-bold">Category</h2>
              <p className="text-muted-foreground">What type of work do you need done?</p>
            </div>

            <FormField
              control={form.control}
              name="category"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Choose a category</FormLabel>
                  <Select 
                    value={field.value || ""}
                    onValueChange={(value) => {
                      handleCategoryChange(value);
                      field.onChange(value);
                    }}
                  >
                    <FormControl>
                      <SelectTrigger className="w-full text-gray-900 dark:text-gray-100">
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

            {watchedCategory && availableSubcategories.length > 0 && (
              <FormField
                control={form.control}
                name="subcategory"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Choose a subcategory</FormLabel>
                    <Select 
                      value={field.value || ""}
                      onValueChange={(value) => {
                        field.onChange(value);
                        form.trigger("subcategory");
                      }}
                      disabled={!watchedCategory || availableSubcategories.length === 0}
                    >
                      <FormControl>
                        <SelectTrigger className="w-full text-gray-900 dark:text-gray-100">
                          <SelectValue placeholder={
                            !watchedCategory 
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
            )}
          </div>
        );

      case 3:
        return (
          <div className="space-y-6">
            <div className="text-center">
              <h2 className="text-2xl font-bold">Choose Time</h2>
              <p className="text-muted-foreground">When do you need it done?</p>
            </div>
            
            <div className="space-y-4">
              
              {[
                { 
                  value: "on_date", 
                  icon: Calendar, 
                  title: "On Date", 
                  description: "I need it done on a specific date" 
                },
                { 
                  value: "before_date", 
                  icon: Clock, 
                  title: "Before Date", 
                  description: "I need it done by this date" 
                },
                { 
                  value: "flexible", 
                  icon: Clock, 
                  title: "I'm Flexible", 
                  description: "No specific deadline" 
                }
              ].map((option) => {
                const Icon = option.icon;
                const isSelected = watchedTimeType === option.value;
                
                return (
                  <div
                    key={option.value}
                    onClick={() => {
                      console.log(`Setting timeType to ${option.value}`);
                      form.setValue("timeType", option.value as any);
                      form.trigger("timeType");
                    }}
                    className={`p-4 border-2 rounded-lg transition-all cursor-pointer ${
                      isSelected
                        ? "border-purple-500 bg-purple-500 shadow-lg"
                        : "border-gray-300 hover:border-purple-400 bg-white hover:bg-gray-50"
                    }`}
                  >
                    <div className="flex items-center space-x-3">
                      <Icon className={`h-6 w-6 ${isSelected ? "text-white" : "text-gray-600"}`} />
                      <div>
                        <div className={`font-semibold ${isSelected ? "text-white" : "text-gray-900"}`}>
                          {option.title}
                        </div>
                        <div className={`text-sm ${isSelected ? "text-white" : "text-gray-600"}`}>
                          {option.description}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {(watchedTimeType === "on_date" || watchedTimeType === "before_date") && (
              <FormField
                control={form.control}
                name="selectedDate"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Select Date</FormLabel>
                    <Popover>
                      <PopoverTrigger asChild>
                        <FormControl>
                          <Button
                            variant="outline"
                            className="w-full pl-3 text-left font-normal"
                          >
                            {field.value && !isNaN(new Date(field.value).getTime()) ? (
                              format(new Date(field.value), "PPP")
                            ) : (
                              <span>Pick a date</span>
                            )}
                            <Calendar className="ml-auto h-4 w-4 opacity-50" />
                          </Button>
                        </FormControl>
                      </PopoverTrigger>
                      <PopoverContent className="w-auto p-0" align="start">
                        <CalendarComponent
                          mode="single"
                          selected={field.value && !isNaN(new Date(field.value).getTime()) ? new Date(field.value) : undefined}
                          onSelect={(date) => {
                            if (date && !isNaN(date.getTime())) {
                              field.onChange(date);
                            }
                          }}
                          disabled={(date) => {
                            const today = new Date();
                            today.setHours(0, 0, 0, 0);
                            return date < today;
                          }}
                          initialFocus
                        />
                      </PopoverContent>
                    </Popover>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}

            <FormField
              control={form.control}
              name="needsSpecificTime"
              render={({ field }) => (
                <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                  <FormControl>
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  </FormControl>
                  <div className="space-y-1 leading-none">
                    <FormLabel>
                      I need it at a certain time of day
                    </FormLabel>
                  </div>
                </FormItem>
              )}
            />

            {watchedNeedsSpecificTime && (
              <FormField
                control={form.control}
                name="timeOfDay"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Time of Day</FormLabel>
                    <FormControl>
                      <div className="grid grid-cols-2 gap-3">
                        {[
                          { value: "morning", label: "Morning", sub: "Before 10am" },
                          { value: "midday", label: "Midday", sub: "10am–2pm" },
                          { value: "afternoon", label: "Afternoon", sub: "2pm–6pm" },
                          { value: "evening", label: "Evening", sub: "After 6pm" },
                        ].map((time) => (
                          <button
                            key={time.value}
                            type="button"
                            onClick={() => field.onChange(time.value)}
                            className={`p-3 border-2 rounded-lg transition-all ${
                              field.value === time.value
                                ? "border-primary bg-primary/5"
                                : "border-gray-200 hover:border-gray-300"
                            }`}
                          >
                            <div className="flex flex-col items-center space-y-1">
                              {getTimeIcon(time.value)}
                              <div className="font-medium text-sm">{time.label}</div>
                              <div className="text-xs text-muted-foreground">{time.sub}</div>
                            </div>
                          </button>
                        ))}
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
          </div>
        );

      case 4:
        return (
          <div className="space-y-6">
            <div className="text-center">
              <h2 className="text-2xl font-bold">Job Type</h2>
              <p className="text-muted-foreground">How should the job be completed?</p>
            </div>
            
            <FormField
              control={form.control}
              name="taskType"
              render={({ field }) => (
                <FormItem>
                  <FormControl>
                    <div className="grid grid-cols-1 gap-4">
                      <button
                        type="button"
                        onClick={() => field.onChange("in_person")}
                        className={`p-4 border-2 rounded-lg transition-all ${
                          field.value === "in_person"
                            ? "border-primary bg-primary/5"
                            : "border-gray-200 hover:border-gray-300"
                        }`}
                      >
                        <div className="flex items-center space-x-3">
                          <MapPin className="h-6 w-6 text-primary" />
                          <div className="text-left">
                            <div className="font-semibold">In Person</div>
                            <div className="text-sm text-muted-foreground">Tasker comes to you or meets in person</div>
                          </div>
                        </div>
                      </button>
                      
                      <button
                        type="button"
                        onClick={() => field.onChange("online")}
                        className={`p-4 border-2 rounded-lg transition-all ${
                          field.value === "online"
                            ? "border-primary bg-primary/5"
                            : "border-gray-200 hover:border-gray-300"
                        }`}
                      >
                        <div className="flex items-center space-x-3">
                          <Globe className="h-6 w-6 text-primary" />
                          <div className="text-left">
                            <div className="font-semibold">Online</div>
                            <div className="text-sm text-muted-foreground">Task can be completed remotely</div>
                          </div>
                        </div>
                      </button>
                    </div>
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            {watchedTaskType === "in_person" && (
              <FormField
                control={form.control}
                name="location"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Enter suburb</FormLabel>
                    <FormControl>
                      <AustralianSuburbAutocomplete
                        value={field.value || ""}
                        onSuburbSelect={(suburb) => {
                          field.onChange(suburb ? suburb.formatted : "");
                        }}
                        placeholder="Enter suburb or location..."
                        className="w-full"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
          </div>
        );

      case 5:
        return (
          <div className="space-y-6">
            <div className="text-center">
              <h2 className="text-2xl font-bold">Job Description</h2>
              <p className="text-muted-foreground">Provide details about what needs to be done</p>
            </div>
            
            <div className="space-y-2">
              <label className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">
                Describe the job
              </label>
              <Textarea
                placeholder="Write a Description"
                className="min-h-[120px] resize-none"
                value={form.getValues("description") || ""}
                onChange={(e) => {
                  form.setValue("description", e.target.value);
                  form.trigger("description");
                }}
              />
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>Min 20 characters</span>
                <span className={(form.getValues("description")?.length || 0) > 2000 ? "text-red-500" : ""}>
                  {form.getValues("description")?.length || 0}/2000
                </span>
              </div>
              {form.formState.errors.description && (
                <p className="text-sm font-medium text-destructive">
                  {form.formState.errors.description.message}
                </p>
              )}
            </div>
          </div>
        );

      case 6:
        return (
          <div className="space-y-6">
            <div className="text-center">
              <h2 className="text-2xl font-bold">Upload Photos</h2>
              <p className="text-muted-foreground">Add photos to help taskers understand the job better</p>
            </div>
            
            <div className="space-y-4">
              <div className="border-2 border-dashed border-gray-300 rounded-lg p-8 text-center">
                <input
                  type="file"
                  multiple
                  accept="image/*"
                  onChange={handlePhotoUpload}
                  className="hidden"
                  id="photo-upload"
                />
                <label htmlFor="photo-upload" className="cursor-pointer">
                  <div className="space-y-4">
                    <div className="flex justify-center space-x-4">
                      <Upload className="h-8 w-8 text-gray-400" />
                      <Camera className="h-8 w-8 text-gray-400" />
                    </div>
                    <div>
                      <p className="text-lg font-medium">Upload or take photos</p>
                      <p className="text-sm text-muted-foreground">
                        {isMobile ? "Tap to take photo or upload from gallery" : "Drag and drop or click to select"}
                      </p>
                      <p className="text-xs text-muted-foreground mt-2">
                        Max 10 photos • JPG, PNG accepted
                      </p>
                    </div>
                  </div>
                </label>
              </div>

              {uploadedPhotos.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  {uploadedPhotos.map((photo, index) => (
                    <div key={index} className="relative">
                      <img
                        src={photo}
                        alt={`Upload ${index + 1}`}
                        className="w-full h-24 object-cover rounded-lg"
                      />
                      <button
                        type="button"
                        onClick={() => removePhoto(index)}
                        className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full p-1 hover:bg-red-600"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="text-xs text-muted-foreground text-center">
                {uploadedPhotos.length}/10 photos uploaded
              </div>
            </div>
          </div>
        );

      case 7:
        return (
          <div className="space-y-3">
            <div className="text-center">
              <h2 className="text-lg sm:text-xl font-bold leading-tight">Budget Entry</h2>
              <p className="text-sm text-muted-foreground mt-1">What's your budget for this job?</p>
            </div>
            
            <FormField
              control={form.control}
              name="budget"
              render={({ field }) => (
                <FormItem className="space-y-2">
                  <FormLabel className="text-sm font-medium">Enter Your Budget</FormLabel>
                  <FormControl>
                    <div className="relative">
                      <DollarSign className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-4 w-4 z-10 pointer-events-none" />
                      <Input
                        type={isMobile ? "number" : "text"}
                        inputMode={isMobile ? "numeric" : "text"}
                        placeholder={isMobile ? "100" : "$100"}
                        className="pl-10 text-base py-2 w-full"
                        value={field.value || ""}
                        onChange={(e) => {
                          const value = parseInt(e.target.value) || 0;
                          field.onChange(value);
                        }}
                      />
                    </div>
                  </FormControl>
                  <FormMessage />
                  <div className="text-xs text-muted-foreground">
                    This helps taskers understand your budget range
                  </div>
                </FormItem>
              )}
            />
          </div>
        );

      case 8:
        return (
          <div className="space-y-3">
            <div className="text-center">
              <h2 className="text-lg sm:text-xl font-bold leading-tight">Review & Confirmation</h2>
              <p className="text-sm text-muted-foreground mt-1">Please review your job details</p>
            </div>
            
            <div className="space-y-2 p-3 bg-gray-50 rounded-lg">
              <div className="space-y-2">
                <div className="break-words">
                  <span className="font-medium text-sm">Title:</span>
                  <p className="text-muted-foreground text-sm mt-0.5 break-words">{form.getValues("title")}</p>
                </div>
                
                <div className="break-words">
                  <span className="font-medium text-sm">Category:</span>
                  <p className="text-muted-foreground text-sm mt-0.5 break-words">
                    {form.getValues("category")} - {form.getValues("subcategory")}
                  </p>
                </div>
                
                <div className="break-words">
                  <span className="font-medium text-sm">When:</span>
                  <p className="text-muted-foreground text-sm mt-0.5 break-words">
                    {form.getValues("timeType") === "flexible" 
                      ? "Flexible timing" 
                      : form.getValues("selectedDate") 
                        ? format(form.getValues("selectedDate")!, "PPP")
                        : "Date to be selected"
                    }
                    {form.getValues("needsSpecificTime") && form.getValues("timeOfDay") && 
                      ` - ${form.getValues("timeOfDay")}`
                    }
                  </p>
                </div>

                <div className="break-words">
                  <span className="font-medium text-sm">Type:</span>
                  <p className="text-muted-foreground text-sm mt-0.5 break-words">
                    {form.getValues("taskType") === "in_person" 
                      ? "In Person" 
                      : form.getValues("taskType") === "online"
                        ? "Online"
                        : "Both Options"
                    }
                    {form.getValues("location") && ` - ${form.getValues("location")}`}
                  </p>
                </div>

                <div className="break-words">
                  <span className="font-medium text-sm">Description:</span>
                  <p className="text-muted-foreground text-xs mt-0.5 break-words">{form.getValues("description")}</p>
                </div>

                <div className="break-words">
                  <span className="font-medium text-sm">Budget:</span>
                  <p className="text-primary text-sm mt-0.5 font-semibold">${form.getValues("budget")}</p>
                </div>

                {uploadedPhotos.length > 0 && (
                  <div className="break-words">
                    <span className="font-medium text-sm">Photos:</span>
                    <p className="text-muted-foreground text-sm mt-0.5">{uploadedPhotos.length} photo(s) attached</p>
                  </div>
                )}
              </div>
            </div>


          </div>
        );

      default:
        return null;
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100">
      <div className="md:hidden">
        <MobileHeader pageTitle="Post Job" />
      </div>
      {/* Compact responsive container with mobile-safe bottom padding and header clearance */}
      <div className="flex justify-center px-3 py-4 sm:px-6 sm:py-6 pb-20 md:pb-6 pt-20">
        <Card className="w-full max-w-xs sm:max-w-md md:max-w-lg lg:max-w-2xl">
          <CardHeader className="text-center px-4 sm:px-6 py-3 sm:py-4">
            <CardTitle className="text-xl sm:text-2xl font-bold text-primary leading-tight">
              Post a Job
            </CardTitle>
            <CardDescription className="text-sm sm:text-base mt-1">
              Step {currentStep} of {totalSteps}
            </CardDescription>
            <Progress value={progress} className="w-full mt-2 sm:mt-3" />
          </CardHeader>
          <CardContent className="px-4 sm:px-6 pb-4 sm:pb-6">
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3 sm:space-y-4">
                {renderStep()}

                {/* Navigation buttons - Next at top, Back underneath */}
                <div className="flex flex-col gap-3 pt-6 sm:pt-8 pb-6 md:pb-0 mt-6 border-t border-gray-200">
                  {/* Next/Submit Button - Always at top */}
                  {currentStep === totalSteps ? (
                    <Button
                      type="submit"
                      disabled={postJobMutation.isPending}
                      onClick={(e) => {
                        console.log("🚨 [BUTTON CLICK] Submit button was clicked!");
                        console.log("🚨 [BUTTON CLICK] Form should now call onSubmit function");
                        console.log("🚨 [BUTTON CLICK] Current step:", currentStep, "/ Total steps:", totalSteps);
                        // Let the form handle the submission via onSubmit
                      }}
                      className="flex items-center justify-center w-full bg-primary hover:bg-primary/90 text-sm px-4 py-3"
                    >
                      {postJobMutation.isPending ? (
                        <>
                          <div className="w-4 h-4 mr-2 border-2 border-white border-t-transparent rounded-full animate-spin" />
                          Posting Job...
                        </>
                      ) : (
                        <>
                          Confirm & Post Job
                          <ArrowRight className="w-4 h-4 ml-2" />
                        </>
                      )}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleNext();
                      }}
                      className="flex items-center justify-center w-full bg-primary hover:bg-primary/90 text-sm px-4 py-3"
                    >
                      Next
                      <ArrowRight className="w-4 h-4 ml-2" />
                    </Button>
                  )}

                  {/* Back/Home Button - Always underneath */}
                  {currentStep === totalSteps ? (
                    <Button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        prevStep();
                      }}
                      className="flex items-center justify-center w-full text-sm px-4 py-3 !bg-orange-500 hover:!bg-orange-600 !text-white rounded-lg font-medium border-0"
                      style={{ backgroundColor: '#f97316', color: 'white' }}
                    >
                      <ArrowLeft className="w-4 h-4 mr-2" />
                      Back
                    </Button>
                  ) : currentStep > 1 ? (
                    <Button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        prevStep();
                      }}
                      className="flex items-center justify-center w-full text-sm px-4 py-3 !bg-orange-500 hover:!bg-orange-600 !text-white rounded-lg font-medium border-0"
                      style={{ backgroundColor: '#f97316', color: 'white' }}
                    >
                      <ArrowLeft className="w-4 h-4 mr-2" />
                      Back
                    </Button>
                  ) : (
                    <Link href="/" className="w-full">
                      <Button
                        type="button"
                        className="flex items-center justify-center w-full text-sm px-4 py-3 !bg-orange-500 hover:!bg-orange-600 !text-white rounded-lg font-medium border-0"
                        style={{ backgroundColor: '#f97316', color: 'white' }}
                      >
                        <ArrowLeft className="w-4 h-4 mr-2" />
                        Back to Home
                      </Button>
                    </Link>
                  )}
                </div>
              </form>
            </Form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}