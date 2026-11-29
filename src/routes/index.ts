import { Router } from 'express';
import auth from './auth';
import users from './users';
import conversations from './conversations';
import upload from './upload';
import invites from './invites';
import push from './push';

const router = Router();
router.use('/auth', auth);
router.use('/users', users);
router.use('/conversations', conversations);
router.use('/upload', upload);
router.use('/invites', invites);
router.use('/push', push);

export default router;
