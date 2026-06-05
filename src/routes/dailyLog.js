import { Router } from 'express';
import { authenticate, requireOrgMember } from '../middleware/auth.js';
import {
  getByDate,
  updateLog,
  addTodo,
  toggleTodo,
  deleteTodo,
  addNote,
  deleteNote,
  listRange,
  carryOverPreview,
  carryOver,
} from '../controllers/dailyLogController.js';

const router = Router();

router.use(authenticate, requireOrgMember);

router.get('/', listRange);                 // ?from=&to=
router.get('/:date/carry-over-preview', carryOverPreview);
router.post('/:date/carry-over', carryOver);
router.get('/:date', getByDate);            // YYYY-MM-DD — log + day aggregate
router.patch('/:date', updateLog);          // journal/mood/highlights

router.post('/:date/todos', addTodo);
router.patch('/:date/todos/:todoId/toggle', toggleTodo);
router.delete('/:date/todos/:todoId', deleteTodo);

router.post('/:date/notes', addNote);
router.delete('/:date/notes/:noteId', deleteNote);

export default router;
