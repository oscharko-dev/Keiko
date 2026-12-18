# Help answer evaluation set

The fixed questions for the help orb's answers (issue
[#4654](https://github.com/oscharko-dev/Keiko/issues/4654)): for every help topic two or three
questions a step answers, one the closing note answers and one the guide does not cover, in English
and German, some phrased as commands. `questions.json` names every source that answers a question.

`npm test` checks the set itself: every topic is covered, and every expected source exists in the
shipped guide. No model is called.

## Measuring a model

Name an OpenAI-compatible endpoint and a model; the key is only needed when the endpoint asks for one.

```
npm run build:packages
KEIKO_HELP_EVAL_BASE_URL=http://127.0.0.1:11434/v1 \
KEIKO_HELP_EVAL_MODEL=<model> \
KEIKO_HELP_EVAL_API_KEY=<key> \
npx vitest run tests/help-answer-eval
```

The run sends each question once, with the production prompt through the Model Gateway, reads the
reply with the production reader and prints the score and every missed question. It passes when at
least 90 % of the answers name an accepted source and no uncovered question gets an answer. A result
belongs to the model and the day it was measured; state both when you report it.
