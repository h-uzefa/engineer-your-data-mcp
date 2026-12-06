export enum Checkout {
  Started = "Checkout Started",
  Completed = "Checkout Completed",
}

export const PAGE = Object.freeze({ VIEWED: "Page Viewed" });

const PREFIX = "app";
export const NAMES = { clicked: `${PREFIX}:clicked` };

export const EVENT_DEFS = {
  INVITED: { name: "User Invited", description: "An invite was sent" },
};

export default { LOGGED_OUT: "Logged Out" };
