export const progress = {
  items: [] as unknown[],
  track(entry: unknown) {
    this.items.push(entry);
  },
};
