/**
 * ✅ Central routing utilities for consistent URL generation
 * This file standardizes all job-related routing across the application
 */

// ==========================================
// JOB ROUTES
// ==========================================

/**
 * Generate a consistent job detail link
 * ✅ Standardized to /jobs/ pattern for consistency
 * @param id - Job ID (string or number)
 * @returns Standardized job detail URL
 */
export const jobLink = (id: string | number): string => {
  return `/jobs/${id}`;
};

/**
 * Generate a job listing/browse link with optional filters
 * @param filters - Optional filter parameters
 * @returns Jobs listing URL with filters
 */
export const jobsListLink = (filters?: {
  category?: string;
  subcategory?: string; 
  location?: string;
  budget?: string;
}): string => {
  const params = new URLSearchParams();
  if (filters) {
    if (filters.category && filters.category !== 'all') params.append('category', filters.category);
    if (filters.subcategory && filters.subcategory !== 'all') params.append('subcategory', filters.subcategory);
    if (filters.location) params.append('location', filters.location);
    if (filters.budget && filters.budget !== 'all') params.append('budget', filters.budget);
  }
  const queryString = params.toString();
  return queryString ? `/jobs?${queryString}` : '/jobs';
};

/**
 * Generate a job sharing link using share tokens
 * @param token - Share token for the job
 * @returns Standardized job sharing URL
 */
export const jobShareLink = (token: string): string => {
  return `/share?t=${token}`;
};

/**
 * Generate a job sharing link for social media/clipboard
 * @param id - Job ID (string or number)
 * @param baseUrl - Base URL (defaults to current origin)
 * @returns Full job sharing URL
 */
export const jobFullShareLink = (id: string | number, baseUrl?: string): string => {
  const origin = baseUrl || window.location.origin;
  return `${origin}${jobLink(id)}`;
};

/**
 * Generate a conversation link for a specific job
 * @param jobId - Job ID (string or number) 
 * @returns Standardized conversation URL
 */
export const jobConversationLink = (jobId: string | number): string => {
  return `/messages/${jobId}`;
};

/**
 * Generate a link to job proposals page
 * @param id - Job ID (string or number)
 * @returns Job proposals URL
 */
export const jobProposalsLink = (id: string | number): string => {
  return `${jobLink(id)}#proposals`;
};

/**
 * Generate a link to job comments section
 * @param id - Job ID (string or number)
 * @returns Job comments URL
 */
export const jobCommentsLink = (id: string | number): string => {
  return `${jobLink(id)}#comments`;
};

// ==========================================
// USER & PROFILE ROUTES
// ==========================================

/**
 * Generate a user profile link
 * @param id - User ID (string or number)
 * @returns User profile URL
 */
export const userProfileLink = (id: string | number): string => {
  return `/profile/${id}`;
};

/**
 * Generate current user's profile settings link
 * @returns Profile settings URL
 */
export const profileSettingsLink = (): string => {
  return '/profile';
};

// ==========================================
// DASHBOARD ROUTES
// ==========================================

/**
 * Generate dashboard link based on user role
 * @param role - User role ('poster', 'tasker', or default)
 * @returns Dashboard URL
 */
export const dashboardLink = (role?: 'poster' | 'tasker'): string => {
  if (role === 'poster') return '/dashboard/poster';
  if (role === 'tasker') return '/dashboard/tasker';
  return '/dashboard';
};

// ==========================================
// POST-ACTION ROUTES
// ==========================================

/**
 * Generate job post success link
 * @param jobId - Optional job ID for specific success page
 * @returns Job post success URL
 */
export const jobPostSuccessLink = (jobId?: string | number): string => {
  return jobId ? `/job-post-success/${jobId}` : '/job-post-success';
};

/**
 * Generate post job link
 * @returns Post job URL
 */
export const postJobLink = (): string => {
  return '/post-job';
};

// ==========================================
// UTILITY FUNCTIONS
// ==========================================

/**
 * Check if a URL matches the job detail pattern
 * @param path - URL path to check
 * @returns Whether the path is a job detail route
 */
export const isJobDetailRoute = (path: string): boolean => {
  return /^\/jobs\/\d+$/i.test(path);
};

/**
 * Extract job ID from a job detail URL
 * @param path - URL path containing job ID
 * @returns Job ID or null if not found
 */
export const extractJobId = (path: string): string | null => {
  const match = path.match(/\/jobs\/(\d+)/i);
  return match ? match[1] : null;
};