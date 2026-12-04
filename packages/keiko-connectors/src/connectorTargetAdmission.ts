export type ConnectorAddressClass = "public" | "private" | "loopback";

/** An adapter's canonical destination and the class authorized by its verification. */
export type ConnectorTargetAdmission<
  Destination extends object,
  AddressClass extends ConnectorAddressClass = ConnectorAddressClass,
> = Readonly<Destination> & { readonly addressClass: AddressClass };
