import { useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Card } from "@/components/ui/card";

import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { formatDistanceToNow } from "date-fns";
import { MessageSquare, Upload, X, Image as ImageIcon } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { formatDisplayName, getUserInitials } from "@/lib/displayName";

interface JobComment {
  id: number;
  jobId: number;
  userId: number;
  content: string;
  attachments?: string[];
  parentId?: number;
  createdAt: string;
  user: {
    firstName: string;
    lastName: string;
    avatar?: string;
    profileImage?: string;
  };
}

interface JobCommentsSectionProps {
  jobId: number;
  currentUser: any;
  jobOwnerId: number;
  isReadOnly?: boolean;
}

export default function JobCommentsSection({ jobId, currentUser, jobOwnerId, isReadOnly = false }: JobCommentsSectionProps) {
  const [newComment, setNewComment] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [replyTo, setReplyTo] = useState<number | null>(null);
  const [replyContent, setReplyContent] = useState("");
  const [imagePopup, setImagePopup] = useState<{ isOpen: boolean; src: string; alt: string }>({
    isOpen: false,
    src: "",
    alt: ""
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Fetch comments with structured query key for proper cache management
  const { data: comments = [], isLoading } = useQuery({
    queryKey: ['/api/jobs', jobId, 'comments'],
    enabled: !!jobId,
    staleTime: 1000 * 60 * 5, // Consider data fresh for 5 minutes
  });

  // Create comment mutation
  const createCommentMutation = useMutation({
    mutationFn: async (data: { content: string; files?: File[]; parentId?: number }) => {
      const formData = new FormData();
      formData.append("content", data.content);
      
      if (data.parentId) {
        formData.append("parentId", data.parentId.toString());
      }

      if (data.files && data.files.length > 0) {
        data.files.forEach(file => {
          formData.append("attachments", file);
        });
      }

      const response = await fetch(`/api/jobs/${jobId}/comments`, {
        method: "POST",
        body: formData,
        credentials: "include",
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to post comment");
      }

      return response.json();
    },
    onSuccess: () => {
      // Clean cache invalidation with structured query key
      queryClient.invalidateQueries({ queryKey: ['/api/jobs', jobId, 'comments'] });
      
      // Reset form state
      if (replyTo) {
        setReplyContent("");
        setReplyTo(null);
      } else {
        setNewComment("");
      }
      setSelectedFiles([]);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      
      toast({
        title: "Comment posted",
        description: "Your comment has been added successfully.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const imageFiles = files.filter(file => file.type.startsWith('image/'));
    
    if (imageFiles.length !== files.length) {
      toast({
        title: "Invalid files",
        description: "Only image files are allowed.",
        variant: "destructive",
      });
      return;
    }

    setSelectedFiles(prev => [...prev, ...imageFiles]);
  };

  const removeFile = (index: number) => {
    setSelectedFiles(prev => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    
    if (!currentUser) {
      toast({
        title: "Sign in required",
        description: "Please sign in to post a comment.",
        variant: "destructive",
      });
      return;
    }

    const content = replyTo ? replyContent : newComment;
    
    if (!content.trim()) {
      toast({
        title: "Content required",
        description: "Please enter a comment.",
        variant: "destructive",
      });
      return;
    }

    // Check if user is trying to attach files but is not the job owner
    if (selectedFiles.length > 0 && userData?.id !== jobOwnerId) {
      toast({
        title: "Attachment not allowed",
        description: "Only job posters can attach images to comments.",
        variant: "destructive",
      });
      return;
    }

    console.log('Submitting comment:', {
      content: content.trim(),
      files: selectedFiles,
      parentId: replyTo || undefined,
    });

    createCommentMutation.mutate({
      content: content.trim(),
      files: selectedFiles,
      parentId: replyTo || undefined,
    });
  };

  // Handle nested user structure
  const userData = currentUser?.user || currentUser;
  const isJobOwner = userData?.id === jobOwnerId;

  if (isLoading) {
    return <div className="text-center py-4">Loading comments...</div>;
  }

  // Group comments by parent
  const commentsList = Array.isArray(comments) ? comments : [];
  const topLevelComments = commentsList.filter((comment: JobComment) => !comment.parentId);
  const replies = commentsList.filter((comment: JobComment) => comment.parentId);

  const getCommentReplies = (commentId: number) => {
    return replies.filter((reply: JobComment) => reply.parentId === commentId);
  };

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* Comment Form - Hidden in read-only mode */}
      {userData && !isReadOnly ? (
        <Card className="p-3 sm:p-4">
          <form onSubmit={handleSubmit} className="space-y-3 sm:space-y-4">
            <div>
              <Textarea
                placeholder="Ask a question or leave a comment about this job..."
                value={replyTo ? replyContent : newComment}
                onChange={(e) => replyTo ? setReplyContent(e.target.value) : setNewComment(e.target.value)}
                rows={3}
                className="resize-none text-sm sm:text-base"
              />
            </div>

            {/* File Upload (only for job owners) */}
            {isJobOwner && (
              <div className="space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-2 self-start"
                  >
                    <Upload className="h-4 w-4 flex-shrink-0" />
                    <span className="text-xs sm:text-sm">Add Images</span>
                  </Button>
                  <span className="text-xs sm:text-sm text-gray-500 break-words leading-relaxed">
                    As the job poster, you can attach images to your responses
                  </span>
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/*"
                  onChange={handleFileSelect}
                  className="hidden"
                />

                {/* Selected Files Preview */}
                {selectedFiles.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
                    {selectedFiles.map((file, index) => (
                      <div key={index} className="relative">
                        <div className="aspect-square bg-gray-100 rounded-lg overflow-hidden">
                          <img
                            src={URL.createObjectURL(file)}
                            alt={`Preview ${index + 1}`}
                            className="w-full h-full object-cover"
                          />
                        </div>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          className="absolute -top-2 -right-2 h-6 w-6 rounded-full p-0"
                          onClick={() => removeFile(index)}
                        >
                          <X className="h-3 w-3" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              {replyTo && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setReplyTo(null);
                    setReplyContent("");
                    setSelectedFiles([]);
                  }}
                  className="self-start text-xs sm:text-sm"
                >
                  Cancel Reply
                </Button>
              )}
              <div className="flex gap-2 sm:ml-auto">
                <Button
                  type="submit"
                  disabled={createCommentMutation.isPending}
                  size="sm"
                  className="text-xs sm:text-sm"
                >
                  {createCommentMutation.isPending 
                    ? "Posting..." 
                    : replyTo 
                      ? "Reply" 
                      : "Post Comment"
                  }
                </Button>
              </div>
            </div>
          </form>
        </Card>
      ) : !isReadOnly ? (
        <Card className="p-3 sm:p-4 text-center">
          <p className="text-gray-600 text-sm sm:text-base">
            <a href="/auth/login" className="text-blue-600 hover:text-blue-800 underline">
              Sign in
            </a> to ask questions or leave comments about this job.
          </p>
        </Card>
      ) : (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 sm:p-4 text-center">
          <p className="text-blue-700 font-medium text-sm sm:text-base">Job Completed - Read Only View</p>
          <p className="text-xs sm:text-sm text-blue-600 mt-1 break-words">This job has been completed. Comments are no longer available.</p>
        </div>
      )}

      {/* Comments List */}
      <div className="space-y-3 sm:space-y-4">
        {topLevelComments.length === 0 ? (
          <div className="text-center py-6 sm:py-8 text-gray-500 text-sm sm:text-base">
            No questions or comments yet. Be the first to ask!
          </div>
        ) : (
          topLevelComments.map((comment: JobComment) => (
            <div key={comment.id} className="space-y-2 sm:space-y-3">
              {/* Main Comment */}
              <Card className="p-3 sm:p-4">
                <div className="flex items-start gap-2 sm:gap-3">
                  <div className="h-7 w-7 sm:h-8 sm:w-8 flex-shrink-0 rounded-full overflow-hidden bg-blue-100 flex items-center justify-center">
                    {(comment.user.profileImage || comment.user.avatar) ? (
                      <img 
                        src={comment.user.profileImage || comment.user.avatar} 
                        alt={comment.user.firstName}
                        className="w-full h-full object-cover"
                        onError={(e) => {
                          const target = e.target as HTMLImageElement;
                          target.style.display = 'none';
                          const fallback = target.nextElementSibling as HTMLElement;
                          if (fallback) fallback.style.display = 'flex';
                        }}
                      />
                    ) : null}
                    <span className="text-blue-600 text-xs sm:text-sm font-medium" style={{ display: (comment.user.profileImage || comment.user.avatar) ? 'none' : 'flex' }}>
                      {getUserInitials(comment.user.firstName, comment.user.lastName)}
                    </span>
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 mb-2">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-gray-900 text-sm sm:text-base truncate">
                          {formatDisplayName(comment.user.firstName, comment.user.lastName)}
                        </span>
                        {comment.userId === jobOwnerId && (
                          <Badge variant="secondary" className="text-xs flex-shrink-0">
                            Job Poster
                          </Badge>
                        )}
                      </div>
                      <span className="text-xs sm:text-sm text-gray-500 flex-shrink-0">
                        {formatDistanceToNow(new Date(comment.createdAt), { addSuffix: true })}
                      </span>
                    </div>

                    <p className="text-gray-700 mb-3 whitespace-pre-wrap text-sm sm:text-base leading-relaxed break-words">{comment.content}</p>

                    {/* Comment Attachments */}
                    {comment.attachments && comment.attachments.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 mb-3">
                        {comment.attachments.map((attachment, index) => (
                          <div key={index} className="relative aspect-square rounded-lg overflow-hidden bg-gray-100">
                            <img 
                              src={`/uploads/${attachment}`}
                              alt={`Attachment ${index + 1}`}
                              className="w-full h-full object-cover hover:scale-105 transition-transform cursor-pointer"
                              onError={(e) => {
                                console.error('Failed to load comment attachment:', attachment);
                                const target = e.target as HTMLImageElement;
                                target.style.display = 'none';
                              }}
                              onClick={() => {
                                setImagePopup({
                                  isOpen: true,
                                  src: `/uploads/${attachment}`,
                                  alt: `Attachment ${index + 1}`
                                });
                              }}
                            />
                            <div className="absolute top-1 sm:top-2 right-1 sm:right-2">
                              <ImageIcon className="h-3 w-3 sm:h-4 sm:w-4 text-white drop-shadow-lg" />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {currentUser && !isReadOnly && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setReplyTo(comment.id);
                          setReplyContent("");
                          setSelectedFiles([]);
                        }}
                        className="text-blue-600 hover:text-blue-800 p-0 h-auto font-normal text-xs sm:text-sm"
                      >
                        <MessageSquare className="h-3 w-3 sm:h-4 sm:w-4 mr-1 flex-shrink-0" />
                        <span>Reply</span>
                      </Button>
                    )}
                  </div>
                </div>
              </Card>

              {/* Replies */}
              {getCommentReplies(comment.id).map((reply: JobComment) => (
                <div key={reply.id} className="ml-4 sm:ml-8">
                  <Card className="p-3 sm:p-4 bg-gray-50">
                    <div className="flex items-start gap-2 sm:gap-3">
                      <div className="h-5 w-5 sm:h-6 sm:w-6 flex-shrink-0 rounded-full overflow-hidden bg-blue-100 flex items-center justify-center">
                        {(reply.user.profileImage || reply.user.avatar) ? (
                          <img 
                            src={reply.user.profileImage || reply.user.avatar} 
                            alt={reply.user.firstName}
                            className="w-full h-full object-cover"
                            onError={(e) => {
                              const target = e.target as HTMLImageElement;
                              target.style.display = 'none';
                              const fallback = target.nextElementSibling as HTMLElement;
                              if (fallback) fallback.style.display = 'flex';
                            }}
                          />
                        ) : null}
                        <span className="text-blue-600 text-xs font-medium" style={{ display: (reply.user.profileImage || reply.user.avatar) ? 'none' : 'flex' }}>
                          {getUserInitials(reply.user.firstName, reply.user.lastName)}
                        </span>
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 mb-2">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-gray-900 text-xs sm:text-sm truncate">
                              {formatDisplayName(reply.user.firstName, reply.user.lastName)}
                            </span>
                            {reply.userId === jobOwnerId && (
                              <Badge variant="secondary" className="text-xs flex-shrink-0">
                                Job Poster
                              </Badge>
                            )}
                          </div>
                          <span className="text-xs text-gray-500 flex-shrink-0">
                            {formatDistanceToNow(new Date(reply.createdAt), { addSuffix: true })}
                          </span>
                        </div>

                        <p className="text-gray-700 text-xs sm:text-sm whitespace-pre-wrap leading-relaxed break-words">{reply.content}</p>

                        {/* Reply Attachments */}
                        {reply.attachments && reply.attachments.length > 0 && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 mt-2">
                            {reply.attachments.map((attachment, index) => (
                              <div key={index} className="relative aspect-square rounded-lg overflow-hidden bg-gray-100">
                                <img 
                                  src={`/uploads/${attachment}`}
                                  alt={`Reply attachment ${index + 1}`}
                                  className="w-full h-full object-cover hover:scale-105 transition-transform cursor-pointer"
                                  onError={(e) => {
                                    console.error('Failed to load reply attachment:', attachment);
                                    const target = e.target as HTMLImageElement;
                                    target.style.display = 'none';
                                  }}
                                  onClick={() => {
                                    setImagePopup({
                                      isOpen: true,
                                      src: `/uploads/${attachment}`,
                                      alt: `Reply attachment ${index + 1}`
                                    });
                                  }}
                                />
                                <div className="absolute top-1 right-1">
                                  <ImageIcon className="h-3 w-3 text-white drop-shadow-lg" />
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </Card>
                </div>
              ))}
            </div>
          ))
        )}
      </div>

      {/* Image Popup Modal */}
      <Dialog open={imagePopup.isOpen} onOpenChange={(open) => setImagePopup({ ...imagePopup, isOpen: open })}>
        <DialogContent className="max-w-[95vw] sm:max-w-4xl max-h-[95vh] p-3 sm:p-6">
          <DialogHeader>
            <DialogTitle className="text-sm sm:text-base">Image Attachment</DialogTitle>
          </DialogHeader>
          <div className="flex justify-center overflow-hidden">
            <img
              src={imagePopup.src}
              alt={imagePopup.alt}
              className="max-w-full max-h-[70vh] sm:max-h-[80vh] object-contain rounded-lg"
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}