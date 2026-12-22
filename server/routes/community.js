import { Router } from 'express';
import {
  getAllCommunities,
  getCommunityById,
  createCommunity,
  joinCommunity,
  leaveCommunity,
  createPost,
  deletePost,
  getJoinRequests,
  handleJoinRequest,
  deleteCommunity,
  addMember,
  removeMember,
  updateCommunity,
  updateMemberRole,
  pollCommunityUpdates
} from '../controllers/communityController.js';
import { authMiddleware, createRateLimiter } from '../middleware/index.js';

const router = Router();

// [SECURITY]: Rate Limiting (Spam & DoS Prevention)
// Uses shared RedisStore automatically when REDIS_URL is configured.
const postRateLimiter = createRateLimiter(
  1 * 60 * 1000,
  5,
  'Too many posts created from this IP, please try again after a minute',
  { prefix: 'rl:community-post:' }
);

router.get('/', authMiddleware, getAllCommunities);
router.get('/:id/updates', authMiddleware, pollCommunityUpdates);
router.get('/:id', authMiddleware, getCommunityById);
router.post('/', authMiddleware, createCommunity);
router.post('/:id/join', authMiddleware, joinCommunity);
router.delete('/:id/leave', authMiddleware, leaveCommunity);
router.post('/:id/posts', authMiddleware, postRateLimiter, createPost);
router.delete('/:id/posts/:postId', authMiddleware, deletePost);

// Join request management
router.get('/:id/requests', authMiddleware, getJoinRequests);
router.put('/requests/:requestId', authMiddleware, handleJoinRequest);

// Admin community management routes
router.delete('/:id', authMiddleware, deleteCommunity);
// ✅ NEW: Admin can update cover photo, link, and guidelines via PUT /community/:id
router.put('/:id', authMiddleware, updateCommunity);
router.post('/:id/members', authMiddleware, addMember);
router.delete('/:id/members/:userId', authMiddleware, removeMember);
router.put('/:id/members/:userId/role', authMiddleware, updateMemberRole);

export default router;
