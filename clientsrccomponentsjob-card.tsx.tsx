import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/user-avatar";
import { useLocation } from "wouter";
import { MapPin, Clock, User } from "lucide-react";
import type { EnhancedJob } from "@shared/schema";
import { formatDistanceToNow } from "date-fns";
import { VerifiedBadge } from "@/components/verified-badge";
import { jobLink } from "@/utils/routes";

interface JobCardProps {
  job: EnhancedJob;
  alternateBackground?: boolean;
}

export default function JobCard({ job, alternateBackground = false }: JobCardProps) {
  const [, navigate] = useLocation();

  const getCategoryColor = (category: string) => {
    const colors = {
      "Home Repair": "bg-[hsl(var(--admin-role))]/10 text-[hsl(var(--admin-role))]",
      "Electrical": "bg-[hsl(var(--poster-role))]/10 text-[hsl(var(--poster-role))]",
      "Plumbing": "bg-[hsl(var(--admin-role))]/10 text-[hsl(var(--admin-role))]", 
      "Cleaning": "bg-[hsl(var(--tasker-role))]/10 text-[hsl(var(--tasker-role))]",
      "Landscaping": "bg-[hsl(var(--tasker-role))]/10 text-[hsl(var(--tasker-role))]",
      "Painting": "bg-primary/10 text-primary"
    };
    return colors[category as keyof typeof colors] || "bg-muted text-muted-foreground";
  };

  return (
    <Card className={`group hover:shadow-2xl hover:shadow-primary/10 transition-all duration-300 ${alternateBackground ? 'bg-gradient-to-br from-slate-100 via-slate-100 to-slate-200/90 dark:from-slate-800/50 dark:via-slate-800/50 dark:to-slate-700/80 border-slate-200/50' : 'bg-gradient-to-br from-white via-white to-white/90 border-gray-100/50'} border-0 hover:border hover:border-primary/20 hover:-translate-y-1 relative overflow-hidden backdrop-blur-sm rounded-none`}>
      {/* Gradient Overlay */}
      <div className="absolute inset-0 bg-gradient-to-br from-transparent via-transparent to-primary/5 opacity-0 group-hover:opacity-100 transition-opacity duration-300"></div>
      
      {/* Shimmer Effect */}
      <div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-300">
        <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/20 to-transparent -skew-x-12 animate-shimmer"></div>
      </div>
      
      <CardContent className="p-8 relative z-10">
        <div className="flex justify-between items-start mb-6">
          <div className="flex-1">
            <h3 className="text-2xl font-bold text-card-foreground mb-3 group-hover:text-primary transition-colors duration-300">{job.title}</h3>
            <p className="text-muted-foreground mb-4 line-clamp-3 text-base leading-relaxed group-hover:text-muted-foreground/80 transition-colors">{job.description}</p>
            <div className="flex items-center text-sm text-muted-foreground space-x-6 mb-3">
              <span className="flex items-center gap-2">
                <div className="p-1.5 rounded-full bg-primary/10 group-hover:bg-primary/20 transition-colors">
                  <MapPin className="h-4 w-4 text-primary" />
                </div>
                <span className="group-hover:text-foreground transition-colors font-medium">{job.location}</span>
              </span>
              <span className="flex items-center gap-2">
                <div className="p-1.5 rounded-full bg-blue-100 dark:bg-blue-900/20 group-hover:bg-blue-200 dark:group-hover:bg-blue-900/40 transition-colors">
                  <Clock className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                </div>
                <span className="group-hover:text-foreground transition-colors font-medium">{formatDistanceToNow(new Date(job.createdAt), { addSuffix: true })}</span>
              </span>
              <Badge className={`${getCategoryColor(job.category)} group-hover:shadow-md transition-all duration-300 px-3 py-1`}>{job.category}</Badge>
            </div>
            <div className="flex items-center text-sm text-muted-foreground">
              <span className="flex items-center gap-2">
                <UserAvatar 
                  src={job.posterProfileImage} 
                  alt={job.contactName || "User"}
                  fallbackText={job.contactName || "U"}
                  className="h-7 w-7 group-hover:scale-105 transition-transform"
                />
                <span 
                  className="group-hover:text-foreground transition-colors font-medium cursor-pointer hover:text-primary hover:underline"
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate(`/user/${job.userId}`);
                  }}
                >
                  Posted by {job.contactName}
                </span>
                <VerifiedBadge 
                  isVerified={(job as any)?.posterVerified || (job as any)?.verified || (job as any)?.isVerifiedProfessional} 
                  size="sm" 
                  showText={false}
                />
              </span>
              <span className="ml-4 text-xs text-muted-foreground/70">Contact details shared after proposal acceptance</span>
            </div>
          </div>
          <div className="text-right ml-6">
            <div className="text-3xl font-bold bg-gradient-to-r from-primary to-purple-600 bg-clip-text text-transparent mb-2">${job.budget > 1000 ? (job.budget / 100).toFixed(0) : job.budget}</div>
            <div className="text-sm text-muted-foreground capitalize font-medium px-2 py-1 bg-muted/50 rounded-full">{job.timelineType}</div>
          </div>
        </div>
        <div className="flex justify-between items-center pt-4 border-t border-border">
          <div className="flex items-center gap-4">
            <div className="text-sm text-muted-foreground">
              <span>Timeline: {
                job.timelineType === 'on_date' && job.timelineDate 
                  ? `On ${new Date(job.timelineDate).toLocaleDateString()}`
                  : job.timelineType === 'before_date' && job.timelineDate
                  ? `Before ${new Date(job.timelineDate).toLocaleDateString()}`
                  : job.timelineType === 'flexible'
                  ? `Flexible - ${job.timeOfDay || 'Any time'}`
                  : 'Flexible timing'
              }</span>
            </div>
            <div className="flex items-center gap-1 text-sm font-medium">
              <User className="h-4 w-4 text-primary" />
              <span className="text-primary">
                {(job as any)?.proposalCount || 0} offer{((job as any)?.proposalCount || 0) !== 1 ? 's' : ''}
              </span>
            </div>
          </div>
          <Button onClick={() => navigate(jobLink(job.id))} className="bg-primary hover:bg-primary/90 text-primary-foreground">
            View Job
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
