import { Router } from 'express';
import auth from './auth';
import users from './users';
import conversations from './conversations';
import upload from './upload';
import invites from './invites';

const router = Router();
router.use('/auth', auth);
router.use('/users', users);
router.use('/conversations', conversations);
router.use('/upload', upload);
router.use('/invites', invites);

export default router;
