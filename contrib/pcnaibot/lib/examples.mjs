// Things to try, for somebody who does not know what to ask for: a tap under 🎨 Picture or 🎬 Video makes the
// card at once, without a chat model (bot.mjs exampleCard). What the button says is ex.<key> in lib/locales;
// without its emoji it is also what stands on the card.
export const EXAMPLES = Object.freeze({
  p1: {
    kind: 'image', shape: 'square',
    prompt: 'A fluffy orange tabby cat in a detailed white astronaut suit with the helmet visor open, floating in front of the large round window of a spaceship, '
      + 'planet Earth glowing blue behind it, curious look straight at the viewer, soft rim light, photorealistic, sharp focus, rich detail.',
  },
  p2: {
    kind: 'image', shape: 'wide',
    prompt: 'A red fox sitting in a quiet snowy forest at dawn, a delicate watercolour painting on textured paper, soft washes of blue and violet in the shadows, '
      + 'warm light on the fur, a few falling snowflakes, loose elegant brushwork, generous white space.',
  },
  p3: {
    kind: 'image', shape: 'tall',
    prompt: 'A vintage poster for a small café: a steaming cup of coffee on a round marble table by a window, morning light, warm cream and terracotta colours, '
      + 'bold flat shapes in an art-deco style. At the top, in large elegant letters, only the word "CAFÉ". No other text.',
  },
  v1: {
    kind: 'video', shape: 'wide',
    prompt: 'A brown horse gallops along a wide empty beach at sunset, its hooves throwing up spray from the shallow water, mane flowing, golden light. '
      + 'The camera glides alongside, low above the sand. Cinematic. Sound of waves, wind and hooves.',
  },
  v2: {
    kind: 'video', shape: 'tall',
    prompt: 'A tall white rocket lifts off from a launch pad by the sea at dawn, bright orange flames and thick clouds of steam rolling outwards. '
      + 'The camera slowly tilts up as it climbs into a pink sky. Cinematic. The deep rumbling roar of the engines.',
  },
  v3: {
    kind: 'video', shape: 'wide',
    prompt: 'A golden retriever puppy bounds through fresh deep snow in a sunny garden, snow on its nose, ears flapping, and jumps towards the camera. '
      + 'Slow motion, low camera angle, cheerful. Soft crunching of the snow and one small happy bark.',
  },
});

// For ⏩ Make it longer, after the words the clip was made from.
export const GO_ON = 'The clip goes on naturally from its last moment: the same scene, people or animals, style, light and camera; the movement continues smoothly, and the sound too.';
