# Voice kit

This folder holds the reference recording for the Qwen voice clone:

- `ref.wav`: a clean 6 to 15 second recording of the voice that starts after a
  pause and ends right at its last word
- `ref.txt`: exactly what is said in it

Both are ignored by git, so a real voice never lands in the repository. They
are copied into the app at deploy time and handed only to a caller that knows
`VOICE_KIT_KEY` (see "Your own Qwen voice" in the main README).
