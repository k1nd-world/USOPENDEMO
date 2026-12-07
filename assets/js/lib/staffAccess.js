let required = false;

export function setStaffAccessConfig(config) {
  required = config?.staffPasswordRequired === true;
}

export function staffPasswordRequired() { return required; }
