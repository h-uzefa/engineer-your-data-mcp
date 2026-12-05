/** Named like the Segment global, but a local module: import evidence beats the bare name. */
export const analytics = {
  track(label: string) {
    return label.length;
  },
};
