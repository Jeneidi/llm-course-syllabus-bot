# Syllabus Bot

Students can ask when an exam takes place or how late work affects a grade. The app uses OpenAI to search uploaded PDFs and checks for a file citation before showing an answer.
In an offline replay, the test accepted **0 of 10 blank replies**, down from **3 of 10** with the old refusal check.
This measures the checker on one fictional syllabus. Live answer accuracy is unmeasured.

## What the checker catches

The old test counted any reply other than the fixed refusal as an answer. Even an empty message passed all three course questions.

The [replay](test/replay.jsonl) runs both rules on the same ten questions. Each gets a blank reply and a valid example. Both rules accept all ten valid examples. The test holds the search, citation and refusal format constant. It uses simulated responses and makes no model calls.

The [live check](test/guardrail.mjs) uses the same questions. It looks for October 14, a 10% daily penalty with a five-day cutoff, and Dr. Lane in the three respective answers. The other seven replies must match the fixed refusal. Phrase checks can miss paraphrases or accept contradictions. The fixture is a short text file. It does not test PDF parsing, multiple courses, instructions hidden in a document or consistency across runs.

## How a question gets answered

1. The browser accepts PDFs up to 4 MiB each to leave room for form data under [Vercel's default request limit](https://vercel.com/docs/functions/limitations). OpenAI indexes the files in one vector store per page load.
2. The app sends the question, [instructions](prompts.js) and file search tool to the Responses API. Follow-ups include the last accepted response ID.
3. The app waits for a complete reply. It allows the fixed refusal without a search. Otherwise it requires a completed search and [file citations](https://developers.openai.com/api/docs/guides/tools-file-search) that refer to indexed uploads. It shows the filenames. Check the original PDF for factual support.

The prompt asks the model to ignore instructions inside a syllabus. The app cannot guarantee that the model follows this rule.

## Key and file handling

Use a deployment you trust. The browser keeps your OpenAI key in memory and optionally in this tab's `sessionStorage`. [Vercel rewrites](vercel.json) route `/api/openai/*` to [the proxy](api/openai-proxy.js). It buffers requests, forwards the key and body to OpenAI, and pipes the response back. The proxy code does not log or persist them.

OpenAI usage can incur charges. The app does not delete uploaded files or vector stores when you close the page. Remove them from your OpenAI account when finished.

## Run the checks

With Node.js 24, run `node --test test/*.test.mjs`. The tests use simulated API calls, including all ten cases in the live script. To regenerate the replay, run `node test/guardrail.test.mjs --record`.

For a paid live run, set `OPENAI_API_KEY` in your environment and run `node test/guardrail.mjs`. It sends each question once to `gpt-4o-mini`. It attempts to delete the test store and file even if setup fails. A failed check, API error or cleanup failure gives a nonzero exit status.

## Run the site

Run `vercel dev` with the Vercel CLI for the site and proxy. Run `vercel` to deploy. A static server such as `python3 -m http.server 8743` serves the page without the proxy, so uploads and chat will fail.
