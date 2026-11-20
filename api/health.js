// GET /api/health - checks that the model endpoint answers
import { health } from '../lib/llm.js';
import { send, wrap } from '../lib/http.js';

export default wrap(async (req, res) => {
  send(res, 200, await health());
});
